//! Streaming AVC/MP4 frame decoding with bounded read-ahead.

use mp4::{Mp4Reader, Mp4Sample};
use openh264::{
    decoder::{DecodeOptions, DecodedYUV, Decoder, Flush},
    formats::YUVSource,
};
use std::{
    fs::File,
    io::{BufReader, Error, ErrorKind, Result},
    path::Path,
    sync::mpsc::{self, Receiver, SyncSender},
};

const MAX_DIMENSION: usize = 4096;
const MAX_PIXELS: usize = 4096 * 2160;
const MAX_FILE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_SAMPLES: u32 = 60 * 60 * 4;

pub struct VideoFrame {
    pub time_ms: f64,
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

pub struct VideoStream {
    receiver: Receiver<Result<VideoFrame>>,
    pending: Option<VideoFrame>,
}

impl VideoStream {
    /// Opens a local, single-video-track AVC clip. The worker retires when the stream is dropped.
    pub fn open(path: &Path, looping: bool) -> Result<Self> {
        let file = File::open(path)?;
        let bytes = file.metadata()?.len();
        if bytes > MAX_FILE_BYTES {
            return Err(invalid("Video exceeds the native clip byte budget"));
        }
        let (sender, receiver) = mpsc::sync_channel(2);
        std::thread::Builder::new()
            .name("forgeax-video".into())
            .spawn(move || {
                if let Err(error) = decode(file, bytes, looping, &sender) {
                    let _ = sender.send(Err(error));
                }
            })?;
        Ok(Self {
            receiver,
            pending: None,
        })
    }

    /// Returns the newest due frame without blocking the caller or retaining a stale frame.
    pub fn poll(&mut self, time_ms: f64) -> Result<Option<VideoFrame>> {
        if !time_ms.is_finite() || time_ms < 0.0 {
            return Err(invalid("Video clock must be finite and non-negative"));
        }
        let mut result = None;
        for _ in 0..3 {
            let frame = match self.pending.take() {
                Some(frame) => frame,
                None => match self.receiver.try_recv() {
                    Ok(frame) => frame?,
                    Err(_) => break,
                },
            };
            if frame.time_ms > time_ms {
                self.pending = Some(frame);
                break;
            }
            result = Some(frame);
        }
        Ok(result)
    }
}

fn invalid(error: impl ToString) -> Error {
    Error::new(ErrorKind::InvalidData, error.to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum YuvMatrix {
    Bt601,
    Bt709,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct YuvColor {
    matrix: YuvMatrix,
    full_range: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct SpsVuiColor {
    matrix: Option<YuvMatrix>,
    full_range: Option<bool>,
}

struct Clip {
    reader: Mp4Reader<BufReader<File>>,
    track_id: u32,
    sample_count: u32,
    length_size: usize,
    parameter_sets: Vec<u8>,
    pts_ms: Vec<f64>,
    duration_ms: f64,
    color: YuvColor,
}

impl Clip {
    fn open(file: File, bytes: u64) -> Result<Self> {
        let reader = Mp4Reader::read_header(BufReader::new(file), bytes).map_err(invalid)?;
        let mut tracks = reader
            .tracks()
            .values()
            .filter(|track| track.media_type().ok() == Some(mp4::MediaType::H264));
        let track = tracks
            .next()
            .ok_or_else(|| invalid("Expected an AVC video track"))?;
        if tracks.next().is_some() {
            return Err(invalid("Expected a single AVC video track"));
        }
        let count = track.sample_count();
        if count == 0 || count > MAX_SAMPLES || track.timescale() == 0 {
            return Err(invalid("Invalid or oversized AVC sample table"));
        }
        checked_pixels(track.width() as usize, track.height() as usize)?;
        let avc = &track
            .trak
            .mdia
            .minf
            .stbl
            .stsd
            .avc1
            .as_ref()
            .ok_or_else(|| invalid("Missing AVC decoder configuration"))?
            .avcc;
        let mut parameter_sets = Vec::new();
        for nal in avc
            .sequence_parameter_sets
            .iter()
            .chain(&avc.picture_parameter_sets)
        {
            append_nal(&mut parameter_sets, &nal.bytes);
        }
        let sps_color = avc
            .sequence_parameter_sets
            .first()
            .map(|sps| parse_sps_vui_color(&sps.bytes))
            .unwrap_or_default();
        let color = resolve_yuv_color(sps_color, track.width() as usize, track.height() as usize);
        let track_id = track.track_id();
        let length_size = usize::from(avc.length_size_minus_one & 3) + 1;
        let ticks_to_ms = 1000.0 / f64::from(track.timescale());
        let mut clip = Self {
            reader,
            track_id,
            sample_count: count,
            length_size,
            parameter_sets,
            pts_ms: Vec::with_capacity(count as usize),
            duration_ms: 0.0,
            color,
        };
        // The demuxer enumerates decode order. The decoder emits frames in display order.
        let mut end_ms: f64 = 0.0;
        for index in 1..=count {
            let sample = clip.sample(index)?;
            let pts = (sample.start_time as f64 + f64::from(sample.rendering_offset)) * ticks_to_ms;
            end_ms = end_ms.max(pts + f64::from(sample.duration) * ticks_to_ms);
            clip.pts_ms.push(pts);
        }
        clip.pts_ms.sort_unstable_by(f64::total_cmp);
        let start = clip.pts_ms[0];
        clip.duration_ms = end_ms - start;
        if clip.duration_ms <= 0.0 {
            return Err(invalid("AVC clip duration must be positive"));
        }
        for pts in &mut clip.pts_ms {
            *pts -= start;
        }
        Ok(clip)
    }

    fn sample(&mut self, index: u32) -> Result<Mp4Sample> {
        self.reader
            .read_sample(self.track_id, index)
            .map_err(invalid)?
            .ok_or_else(|| invalid("Missing AVC sample"))
    }
}

fn append_nal(packet: &mut Vec<u8>, nal: &[u8]) {
    packet.extend_from_slice(&[0, 0, 0, 1]);
    packet.extend_from_slice(nal);
}

fn append_sample(packet: &mut Vec<u8>, mut bytes: &[u8], length_size: usize) -> Result<()> {
    while !bytes.is_empty() {
        let prefix = bytes
            .get(..length_size)
            .ok_or_else(|| invalid("Truncated AVC length"))?;
        let length = prefix
            .iter()
            .fold(0usize, |length, byte| (length << 8) | usize::from(*byte));
        bytes = &bytes[length_size..];
        if length == 0 || length > bytes.len() {
            return Err(invalid("Invalid AVC NAL length"));
        }
        append_nal(packet, &bytes[..length]);
        bytes = &bytes[length..];
    }
    Ok(())
}

fn checked_pixels(width: usize, height: usize) -> Result<usize> {
    if width == 0
        || height == 0
        || width > MAX_DIMENSION
        || height > MAX_DIMENSION
        || width * height > MAX_PIXELS
    {
        return Err(invalid("Video exceeds the native frame dimensions budget"));
    }
    Ok(width * height)
}

struct BitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    fn read_bit(&mut self) -> Option<u32> {
        let byte_idx = self.bit_pos >> 3;
        let byte = *self.data.get(byte_idx)?;
        let shift = 7 - (self.bit_pos & 7);
        self.bit_pos += 1;
        Some(u32::from((byte >> shift) & 1))
    }

    fn read_bits(&mut self, count: usize) -> Option<u32> {
        if count > 32 {
            return None;
        }
        let mut value = 0u32;
        for _ in 0..count {
            value = (value << 1) | self.read_bit()?;
        }
        Some(value)
    }

    fn read_ue(&mut self) -> Option<u32> {
        let mut leading_zeros = 0usize;
        while self.read_bit()? == 0 {
            leading_zeros += 1;
            if leading_zeros > 31 {
                return None;
            }
        }
        if leading_zeros == 0 {
            return Some(0);
        }
        let suffix = self.read_bits(leading_zeros)?;
        Some(((1u32 << leading_zeros) - 1).checked_add(suffix)?)
    }

    fn read_se(&mut self) -> Option<i32> {
        let code = self.read_ue()?;
        let magnitude = ((code + 1) >> 1) as i32;
        Some(if code & 1 == 1 { magnitude } else { -magnitude })
    }
}

fn nal_to_rbsp(nal: &[u8]) -> Vec<u8> {
    let mut rbsp = Vec::with_capacity(nal.len());
    let mut zeros = 0usize;
    for &byte in nal {
        if zeros == 2 && byte == 3 {
            zeros = 0;
            continue;
        }
        rbsp.push(byte);
        zeros = if byte == 0 { zeros + 1 } else { 0 };
    }
    rbsp
}

fn is_high_profile(profile_idc: u32) -> bool {
    matches!(
        profile_idc,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    )
}

fn skip_scaling_list(bits: &mut BitReader<'_>, size: usize) -> Option<()> {
    let mut last_scale = 8i32;
    let mut next_scale = 8i32;
    for _ in 0..size {
        if next_scale != 0 {
            let delta = bits.read_se()?;
            next_scale = (last_scale + delta + 256) % 256;
        }
        last_scale = if next_scale == 0 {
            last_scale
        } else {
            next_scale
        };
    }
    Some(())
}

fn skip_high_profile_fields(bits: &mut BitReader<'_>) -> Option<()> {
    let chroma_format_idc = bits.read_ue()?;
    if chroma_format_idc == 3 {
        bits.read_bit()?;
    }
    bits.read_ue()?;
    bits.read_ue()?;
    bits.read_bit()?;
    if bits.read_bit()? == 1 {
        let count = if chroma_format_idc != 3 { 8 } else { 12 };
        for i in 0..count {
            if bits.read_bit()? == 1 {
                skip_scaling_list(bits, if i < 6 { 16 } else { 64 })?;
            }
        }
    }
    Some(())
}

fn parse_vui_color(bits: &mut BitReader<'_>) -> Option<SpsVuiColor> {
    if bits.read_bit()? == 1 {
        let aspect_ratio_idc = bits.read_bits(8)?;
        if aspect_ratio_idc == 255 {
            bits.read_bits(16)?;
            bits.read_bits(16)?;
        }
    }
    if bits.read_bit()? == 1 {
        bits.read_bit()?;
    }
    if bits.read_bit()? == 0 {
        return Some(SpsVuiColor::default());
    }
    bits.read_bits(3)?;
    let full_range = Some(bits.read_bit()? == 1);
    let mut matrix = None;
    if bits.read_bit()? == 1 {
        bits.read_bits(8)?;
        bits.read_bits(8)?;
        matrix = match bits.read_bits(8)? {
            1 => Some(YuvMatrix::Bt709),
            5 | 6 => Some(YuvMatrix::Bt601),
            _ => None,
        };
    }
    Some(SpsVuiColor { matrix, full_range })
}

fn parse_sps_vui_color(sps_nal: &[u8]) -> SpsVuiColor {
    let Some(&header) = sps_nal.first() else {
        return SpsVuiColor::default();
    };
    if (header & 0x1f) != 7 {
        return SpsVuiColor::default();
    }
    let rbsp = nal_to_rbsp(&sps_nal[1..]);
    let mut bits = BitReader::new(&rbsp);
    let parsed = (|| -> Option<SpsVuiColor> {
        let profile_idc = bits.read_bits(8)?;
        bits.read_bits(8)?;
        bits.read_bits(8)?;
        bits.read_ue()?;
        if is_high_profile(profile_idc) {
            skip_high_profile_fields(&mut bits)?;
        }
        bits.read_ue()?;
        match bits.read_ue()? {
            0 => {
                bits.read_ue()?;
            }
            1 => {
                bits.read_bit()?;
                bits.read_se()?;
                bits.read_se()?;
                let cycle_len = bits.read_ue()?;
                for _ in 0..cycle_len {
                    bits.read_se()?;
                }
            }
            _ => {}
        }
        bits.read_ue()?;
        bits.read_bit()?;
        bits.read_ue()?;
        bits.read_ue()?;
        if bits.read_bit()? == 0 {
            bits.read_bit()?;
        }
        bits.read_bit()?;
        if bits.read_bit()? == 1 {
            for _ in 0..4 {
                bits.read_ue()?;
            }
        }
        if bits.read_bit()? == 1 {
            parse_vui_color(&mut bits)
        } else {
            Some(SpsVuiColor::default())
        }
    })();
    parsed.unwrap_or_default()
}

fn resolve_yuv_color(sps: SpsVuiColor, width: usize, height: usize) -> YuvColor {
    let default_matrix = if width >= 1280 || height >= 720 {
        YuvMatrix::Bt709
    } else {
        YuvMatrix::Bt601
    };
    YuvColor {
        matrix: sps.matrix.unwrap_or(default_matrix),
        full_range: sps.full_range.unwrap_or(false),
    }
}

struct YuvCoeffs {
    y_offset: i32,
    cy: i32,
    crv: i32,
    cgu: i32,
    cgv: i32,
    cbu: i32,
}

fn yuv_coeffs(color: YuvColor) -> YuvCoeffs {
    match (color.matrix, color.full_range) {
        // ITU-R BT.709 (Kr=0.2126, Kb=0.0722), Q16 fixed-point
        (YuvMatrix::Bt709, false) => YuvCoeffs {
            y_offset: 16,
            cy: 76309,
            crv: 117489,
            cgu: -13975,
            cgv: -34925,
            cbu: 138438,
        },
        (YuvMatrix::Bt709, true) => YuvCoeffs {
            y_offset: 0,
            cy: 65536,
            crv: 103206,
            cgu: -12277,
            cgv: -30679,
            cbu: 121609,
        },
        // ITU-R BT.601 (Kr=0.299, Kb=0.114), Q16 fixed-point
        (YuvMatrix::Bt601, false) => YuvCoeffs {
            y_offset: 16,
            cy: 76309,
            crv: 104597,
            cgu: -25674,
            cgv: -53279,
            cbu: 132201,
        },
        (YuvMatrix::Bt601, true) => YuvCoeffs {
            y_offset: 0,
            cy: 65536,
            crv: 91881,
            cgu: -22553,
            cgv: -46802,
            cbu: 116130,
        },
    }
}

#[inline(always)]
fn write_yuv_pixel(y: u8, r_off: i32, g_off: i32, b_off: i32, c: &YuvCoeffs, dst: &mut [u8]) {
    let y_val = (i32::from(y) - c.y_offset) * c.cy + 32768;
    dst[0] = ((y_val + r_off) >> 16).clamp(0, 255) as u8;
    dst[1] = ((y_val + g_off) >> 16).clamp(0, 255) as u8;
    dst[2] = ((y_val + b_off) >> 16).clamp(0, 255) as u8;
    dst[3] = 255;
}

fn write_yuv420_planes_to_rgba8(
    y_plane: &[u8],
    u_plane: &[u8],
    v_plane: &[u8],
    dim: (usize, usize),
    strides: (usize, usize, usize),
    color: YuvColor,
    target: &mut [u8],
) {
    let (width, height) = dim;
    let c = yuv_coeffs(color);
    let pairs_w = width / 2;
    let pairs_h = height / 2;
    let row_bytes = width * 4;

    // Process 2x2 luma blocks sharing a single chroma sample to cut chroma loads and multiplies 4x.
    for row_pair in 0..pairs_h {
        let row0 = row_pair * 2;
        let row1 = row0 + 1;
        let y_row0 = &y_plane[row0 * strides.0..row0 * strides.0 + width];
        let y_row1 = &y_plane[row1 * strides.0..row1 * strides.0 + width];
        let u_row = &u_plane[row_pair * strides.1..row_pair * strides.1 + (width + 1) / 2];
        let v_row = &v_plane[row_pair * strides.2..row_pair * strides.2 + (width + 1) / 2];
        let (dst_row0, dst_row1) = target[row0 * row_bytes..(row1 + 1) * row_bytes].split_at_mut(row_bytes);

        for (col_pair, ((dst0, dst1), (y0, y1))) in dst_row0[..pairs_w * 8]
            .chunks_exact_mut(8)
            .zip(dst_row1[..pairs_w * 8].chunks_exact_mut(8))
            .zip(y_row0[..pairs_w * 2].chunks_exact(2).zip(y_row1[..pairs_w * 2].chunks_exact(2)))
            .enumerate()
        {
            let u_val = i32::from(u_row[col_pair]) - 128;
            let v_val = i32::from(v_row[col_pair]) - 128;
            let r_off = c.crv * v_val;
            let g_off = c.cgu * u_val + c.cgv * v_val;
            let b_off = c.cbu * u_val;

            write_yuv_pixel(y0[0], r_off, g_off, b_off, &c, &mut dst0[0..4]);
            write_yuv_pixel(y0[1], r_off, g_off, b_off, &c, &mut dst0[4..8]);
            write_yuv_pixel(y1[0], r_off, g_off, b_off, &c, &mut dst1[0..4]);
            write_yuv_pixel(y1[1], r_off, g_off, b_off, &c, &mut dst1[4..8]);
        }

        if width & 1 == 1 {
            let col = width - 1;
            let u_val = i32::from(u_row[pairs_w]) - 128;
            let v_val = i32::from(v_row[pairs_w]) - 128;
            let r_off = c.crv * v_val;
            let g_off = c.cgu * u_val + c.cgv * v_val;
            let b_off = c.cbu * u_val;
            let px = col * 4;
            write_yuv_pixel(y_row0[col], r_off, g_off, b_off, &c, &mut dst_row0[px..px + 4]);
            write_yuv_pixel(y_row1[col], r_off, g_off, b_off, &c, &mut dst_row1[px..px + 4]);
        }
    }

    if height & 1 == 1 {
        let row = height - 1;
        let y_row = &y_plane[row * strides.0..row * strides.0 + width];
        let u_row = &u_plane[(row >> 1) * strides.1..];
        let v_row = &v_plane[(row >> 1) * strides.2..];
        let dst_row = &mut target[row * row_bytes..(row + 1) * row_bytes];
        for col in 0..width {
            let u_val = i32::from(u_row[col >> 1]) - 128;
            let v_val = i32::from(v_row[col >> 1]) - 128;
            let r_off = c.crv * v_val;
            let g_off = c.cgu * u_val + c.cgv * v_val;
            let b_off = c.cbu * u_val;
            let px = col * 4;
            write_yuv_pixel(y_row[col], r_off, g_off, b_off, &c, &mut dst_row[px..px + 4]);
        }
    }
}

fn send_frame(
    frame: DecodedYUV<'_>,
    pts: Option<&f64>,
    cycle_start: f64,
    color: YuvColor,
    sender: &SyncSender<Result<VideoFrame>>,
) -> Result<bool> {
    let pts = *pts.ok_or_else(|| invalid("Decoded frames exceed the AVC sample table"))?;
    let (width, height) = frame.dimensions();
    let mut rgba = vec![0; checked_pixels(width, height)? * 4];
    write_yuv420_planes_to_rgba8(
        frame.y(),
        frame.u(),
        frame.v(),
        (width, height),
        frame.strides(),
        color,
        &mut rgba,
    );
    Ok(sender
        .send(Ok(VideoFrame {
            time_ms: cycle_start + pts,
            width: width as u32,
            height: height as u32,
            rgba,
        }))
        .is_ok())
}

fn decode(
    file: File,
    bytes: u64,
    looping: bool,
    sender: &SyncSender<Result<VideoFrame>>,
) -> Result<()> {
    let mut clip = Clip::open(file, bytes)?;
    let mut cycle_start = 0.0;
    let mut packet = Vec::new();
    loop {
        let mut decoder = Decoder::new().map_err(invalid)?;
        let mut frame_index = 0;
        for index in 1..=clip.sample_count {
            let sample = clip.sample(index)?;
            packet.clear();
            if index == 1 {
                packet.extend_from_slice(&clip.parameter_sets);
            }
            append_sample(&mut packet, &sample.bytes, clip.length_size)?;
            let options = DecodeOptions::new().flush_after_decode(Flush::NoFlush);
            if let Some(frame) = decoder
                .decode_with_options(&packet, options)
                .map_err(invalid)?
            {
                if !send_frame(
                    frame,
                    clip.pts_ms.get(frame_index),
                    cycle_start,
                    clip.color,
                    sender,
                )? {
                    return Ok(());
                }
                frame_index += 1;
            }
        }
        for frame in decoder.flush_remaining().map_err(invalid)? {
            if !send_frame(
                frame,
                clip.pts_ms.get(frame_index),
                cycle_start,
                clip.color,
                sender,
            )? {
                return Ok(());
            }
            frame_index += 1;
        }
        if frame_index != clip.pts_ms.len() {
            return Err(invalid("AVC decoder did not produce all declared frames"));
        }
        if !looping {
            return Ok(());
        }
        cycle_start += clip.duration_ms;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct BitWriter {
        bytes: Vec<u8>,
        cur: u8,
        used: u8,
    }

    impl BitWriter {
        fn new() -> Self {
            Self {
                bytes: Vec::new(),
                cur: 0,
                used: 0,
            }
        }

        fn push_bit(&mut self, bit: u8) {
            self.cur = (self.cur << 1) | (bit & 1);
            self.used += 1;
            if self.used == 8 {
                self.bytes.push(self.cur);
                self.cur = 0;
                self.used = 0;
            }
        }

        fn push_bits(&mut self, val: u32, count: usize) {
            for i in (0..count).rev() {
                self.push_bit(((val >> i) & 1) as u8);
            }
        }

        fn push_ue(&mut self, val: u32) {
            let code = val + 1;
            let bits = 32 - code.leading_zeros() as usize;
            for _ in 0..(bits - 1) {
                self.push_bit(0);
            }
            self.push_bits(code, bits);
        }

        fn finish(mut self) -> Vec<u8> {
            if self.used > 0 {
                self.bytes.push(self.cur << (8 - self.used));
            }
            self.bytes
        }
    }

    fn build_test_sps(profile_idc: u32, vui: Option<(bool, u8)>) -> Vec<u8> {
        let mut w = BitWriter::new();
        w.push_bits(profile_idc, 8);
        w.push_bits(0, 8);
        w.push_bits(40, 8);
        w.push_ue(0);
        if is_high_profile(profile_idc) {
            w.push_ue(1);
            w.push_ue(0);
            w.push_ue(0);
            w.push_bit(0);
            w.push_bit(0);
        }
        w.push_ue(0);
        w.push_ue(0);
        w.push_ue(0);
        w.push_ue(2);
        w.push_bit(0);
        w.push_ue(119);
        w.push_ue(67);
        w.push_bit(1);
        w.push_bit(1);
        w.push_bit(0);
        if let Some((full_range, matrix_coeffs)) = vui {
            w.push_bit(1);
            w.push_bit(0);
            w.push_bit(0);
            w.push_bit(1);
            w.push_bits(5, 3);
            w.push_bit(u8::from(full_range));
            w.push_bit(1);
            w.push_bits(1, 8);
            w.push_bits(1, 8);
            w.push_bits(u32::from(matrix_coeffs), 8);
        } else {
            w.push_bit(0);
        }
        let mut nal = vec![0x67];
        nal.extend_from_slice(&w.finish());
        nal
    }

    #[test]
    fn parses_sps_vui_bt709_limited_and_bt601_full() {
        let sps_709 = build_test_sps(100, Some((false, 1)));
        assert_eq!(
            parse_sps_vui_color(&sps_709),
            SpsVuiColor {
                matrix: Some(YuvMatrix::Bt709),
                full_range: Some(false),
            }
        );

        let sps_601 = build_test_sps(66, Some((true, 6)));
        assert_eq!(
            parse_sps_vui_color(&sps_601),
            SpsVuiColor {
                matrix: Some(YuvMatrix::Bt601),
                full_range: Some(true),
            }
        );
    }

    #[test]
    fn resolves_default_matrix_by_resolution_when_vui_absent() {
        let sps_none = build_test_sps(100, None);
        let parsed = parse_sps_vui_color(&sps_none);
        assert_eq!(
            resolve_yuv_color(parsed, 1920, 1080),
            YuvColor {
                matrix: YuvMatrix::Bt709,
                full_range: false,
            }
        );
        assert_eq!(
            resolve_yuv_color(parsed, 640, 480),
            YuvColor {
                matrix: YuvMatrix::Bt601,
                full_range: false,
            }
        );
    }

    #[test]
    fn yuv420_bt709_and_bt601_endpoints_and_warm_chroma() {
        let bt709_tv = YuvColor {
            matrix: YuvMatrix::Bt709,
            full_range: false,
        };
        let bt601_tv = YuvColor {
            matrix: YuvMatrix::Bt601,
            full_range: false,
        };
        let mut out = [0u8; 4];

        write_yuv420_planes_to_rgba8(&[16], &[128], &[128], (1, 1), (1, 1, 1), bt709_tv, &mut out);
        assert_eq!(out, [0, 0, 0, 255]);

        write_yuv420_planes_to_rgba8(&[235], &[128], &[128], (1, 1), (1, 1, 1), bt709_tv, &mut out);
        assert_eq!(out, [255, 255, 255, 255]);

        // Warm sunset pixel (Y=128, U=116, V=168): BT.709 yields noticeably higher R and G than BT.601
        let mut out_709 = [0u8; 4];
        let mut out_601 = [0u8; 4];
        write_yuv420_planes_to_rgba8(&[128], &[116], &[168], (1, 1), (1, 1, 1), bt709_tv, &mut out_709);
        write_yuv420_planes_to_rgba8(&[128], &[116], &[168], (1, 1), (1, 1, 1), bt601_tv, &mut out_601);
        assert!(out_709[0] > out_601[0] + 6, "BT.709 R={} should exceed BT.601 R={}", out_709[0], out_601[0]);
        assert!(out_709[1] > out_601[1] + 6, "BT.709 G={} should exceed BT.601 G={}", out_709[1], out_601[1]);
        assert_eq!(out_709[3], 255);

        // Full-range black & white
        let bt709_full = YuvColor {
            matrix: YuvMatrix::Bt709,
            full_range: true,
        };
        write_yuv420_planes_to_rgba8(&[0], &[128], &[128], (1, 1), (1, 1, 1), bt709_full, &mut out);
        assert_eq!(out, [0, 0, 0, 255]);
        write_yuv420_planes_to_rgba8(&[255], &[128], &[128], (1, 1), (1, 1, 1), bt709_full, &mut out);
        assert_eq!(out, [255, 255, 255, 255]);

        // 3x3 odd dimensions exercise 2x2 fast path + odd column + odd row tails.
        let y3 = [0u8, 255, 0, 255, 0, 255, 0, 255, 0];
        let uv3 = [128u8, 128, 128, 128];
        let mut out3 = [0u8; 3 * 3 * 4];
        write_yuv420_planes_to_rgba8(&y3, &uv3, &uv3, (3, 3), (3, 2, 2), bt709_full, &mut out3);
        for (i, &luma) in y3.iter().enumerate() {
            assert_eq!(&out3[i * 4..i * 4 + 4], &[luma, luma, luma, 255]);
        }
    }
}
