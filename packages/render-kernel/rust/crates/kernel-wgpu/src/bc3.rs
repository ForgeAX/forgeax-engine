//! BC3 blocks are independent XY slices. A device without the optional sliced-3D
//! feature can sample the same mip chain as RGBA8 with hardware XYZ filtering.

fn unpack_565(value: u16) -> [u8; 3] {
    let r = (value >> 11) as u8;
    let g = ((value >> 5) & 63) as u8;
    let b = (value & 31) as u8;
    [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)]
}

fn decode_block(bytes: &[u8], rgba: &mut [[u8; 4]; 16]) {
    let mut alpha = [0u8; 8];
    alpha[..2].copy_from_slice(&bytes[..2]);
    let a0 = u16::from(bytes[0]);
    let a1 = u16::from(bytes[1]);
    let n = if a0 > a1 { 7 } else { 5 };
    for i in 1..n {
        alpha[i as usize + 1] = (((n - i) * a0 + i * a1 + n / 2) / n) as u8;
    }
    if n == 5 {
        alpha[7] = 255;
    }
    let mut alpha_indices = u64::from_le_bytes(bytes[..8].try_into().unwrap()) >> 16;
    let mut color_indices = u32::from_le_bytes(bytes[12..16].try_into().unwrap());
    let mut rgb = [[0u8; 3]; 4];
    rgb[0] = unpack_565(u16::from_le_bytes([bytes[8], bytes[9]]));
    rgb[1] = unpack_565(u16::from_le_bytes([bytes[10], bytes[11]]));
    // Unlike BC1, BC3 always has four colors, independent of endpoint order.
    for channel in 0..3 {
        let c0 = u16::from(rgb[0][channel]);
        let c1 = u16::from(rgb[1][channel]);
        rgb[2][channel] = ((2 * c0 + c1 + 1) / 3) as u8;
        rgb[3][channel] = ((c0 + 2 * c1 + 1) / 3) as u8;
    }
    for pixel in rgba {
        pixel[..3].copy_from_slice(&rgb[(color_indices & 3) as usize]);
        pixel[3] = alpha[(alpha_indices & 7) as usize];
        color_indices >>= 2;
        alpha_indices >>= 3;
    }
}

/// Decode one complete mip. Edge blocks at the tail can contain padding.
pub(super) fn decode_mip(bytes: &[u8], width: usize, height: usize, output: &mut Vec<u8>) {
    let columns = width.div_ceil(4);
    let rows = height.div_ceil(4);
    let slices = bytes.len() / (columns * rows * 16);
    output.resize(width * height * slices * 4, 0);
    let mut rgba = [[0u8; 4]; 16];
    let mut blocks = bytes.chunks_exact(16);
    for z in 0..slices {
        for by in 0..rows {
            for bx in 0..columns {
                decode_block(blocks.next().unwrap(), &mut rgba);
                for y in 0..4.min(height - by * 4) {
                    let row = (z * height + by * 4 + y) * width + bx * 4;
                    for x in 0..4.min(width - bx * 4) {
                        let offset = (row + x) * 4;
                        output[offset..offset + 4].copy_from_slice(&rgba[y * 4 + x]);
                    }
                }
            }
        }
    }
}

#[test]
fn decodes_endpoints_and_interpolation_in_both_alpha_modes() {
    let mut rgba = [[0u8; 4]; 16];
    let mut block = [0u8; 16];
    block[..2].copy_from_slice(&[0, 100]);
    block[2..4].copy_from_slice(&(2u16 | (6 << 3) | (7 << 6) | (1 << 9)).to_le_bytes());
    block[8..12].copy_from_slice(&[31, 0, 0, 248]);
    block[12] = 0b11_10_01_00;
    decode_block(&block, &mut rgba);
    assert_eq!(rgba[0], [0, 0, 255, 20]);
    assert_eq!(rgba[1], [255, 0, 0, 0]);
    assert_eq!(rgba[2], [85, 0, 170, 255]);
    assert_eq!(rgba[3], [170, 0, 85, 100]);
    block[..2].copy_from_slice(&[210, 0]);
    decode_block(&block, &mut rgba);
    assert_eq!(rgba[0][3], 180);
    assert_eq!(rgba[1][3], 60);
    assert_eq!(rgba[2][3], 30);
}

#[test]
fn tail_mip_crops_blocks_and_preserves_slice_order() {
    let mut data = [0u8; 32];
    data[0] = 31;
    data[16] = 89;
    let mut pixels = Vec::new();
    decode_mip(&data, 3, 1, &mut pixels);
    assert_eq!(pixels.len(), 24);
    assert_eq!(pixels[11], 31);
    assert_eq!(pixels[15], 89);
}
