use std::sync::{Arc, Mutex};

use crate::stylo_to_parley;
use app_units::Au;
use parley::fontique::{Query, QueryFont, QueryStatus};
use parley::{FontContext, FontVariation};
use skrifa::MetadataProvider as _;
use skrifa::charmap::Charmap;
use skrifa::instance::{LocationRef, Size};
use skrifa::metrics::{GlyphMetrics, Metrics};
use style::properties::style_structs::Font as FontStyles;
use style::{
    device::servo::FontMetricsProvider,
    font_metrics::FontMetrics,
    values::computed::{CSSPixelLength, font::QueryFontMetricsFlags},
};

/// Query fontique for the fonts matching `font_styles` (family list and attributes).
fn query_for_font_styles<'a>(
    font_ctx: &'a mut FontContext,
    font_styles: &'a FontStyles,
) -> parley::fontique::Query<'a> {
    use parley::fontique::Attributes;

    let mut query = font_ctx.collection.query(&mut font_ctx.source_cache);
    let families = font_styles
        .font_family
        .families
        .iter()
        .map(stylo_to_parley::query_font_family);
    query.set_families(families);
    query.set_attributes(Attributes {
        width: stylo_to_parley::font_width(font_styles.font_width),
        weight: stylo_to_parley::font_weight(font_styles.font_weight),
        style: stylo_to_parley::font_style(font_styles.font_style),
    });
    query
}

fn find_font_for(query: &mut Query, ch: char) -> Option<QueryFont> {
    let mut font = None;
    query.matches_with(|q_font: &QueryFont| {
        use skrifa::MetadataProvider;

        let Ok(font_ref) = skrifa::FontRef::from_index(q_font.blob.as_ref(), q_font.index) else {
            return QueryStatus::Continue;
        };

        let charmap = font_ref.charmap();
        if charmap.map(ch).is_some() {
            font = Some(q_font.clone());
            QueryStatus::Stop
        } else {
            QueryStatus::Continue
        }
    });
    font
}

/// Scales the advance the same way as Parley's shaped glyph advances (font units × size / upem)
/// rather than with skrifa's FreeType-compatible fixed-point scale, so that `ch`/`ic`
/// lengths exactly match the width of the corresponding laid-out text.
fn advance_of(
    query: &mut Query,
    ch: char,
    font_size: f32,
    variations: &[FontVariation],
) -> Option<(f32, Option<f32>)> {
    let font = find_font_for(query, ch)?;
    let font_ref = skrifa::FontRef::from_index(font.blob.as_ref(), font.index).ok()?;
    let location = font_ref.axes().location(
        font.synthesis.variation_settings().iter().copied().chain(
            variations
                .iter()
                .map(|v| (skrifa::Tag::from_be_bytes(v.tag.to_bytes()), v.value)),
        ),
    );
    let location_ref = LocationRef::from(&location);
    let metrics = Metrics::new(&font_ref, Size::unscaled(), location_ref);
    let upem = metrics.units_per_em;
    if upem == 0 {
        return None;
    }
    let glyph_metrics = GlyphMetrics::new(&font_ref, Size::unscaled(), location_ref);
    let char_map = Charmap::new(&font_ref);
    let glyph_id = char_map.map(ch)?;
    let advance = glyph_metrics.advance_width(glyph_id)?;
    let scale = font_size / upem as f32;
    Some((
        advance * scale,
        metrics.average_width.map(|width| width * scale),
    ))
}

impl BlitzFontMetricsProvider {
    /// HTML text controls use the font's average advance. Match Chromium's CJK
    /// heuristic: fonts whose average describes a full-width ideograph use `0`
    /// instead. This stays separate from CSS `ch`, which always means `0`.
    pub(crate) fn control_character_width(
        &self,
        font_styles: &FontStyles,
        font_size: CSSPixelLength,
    ) -> f32 {
        let mut font_ctx = self.font_ctx.lock().unwrap();
        let mut query = query_for_font_styles(&mut font_ctx, font_styles);
        let variations = stylo_to_parley::font_variations(&font_styles.font_variation_settings);
        let Some((zero, average)) = advance_of(&mut query, '0', font_size.px(), &variations) else {
            return font_size.px() * 0.5;
        };
        average
            .filter(|width| *width > 0.0 && *width <= zero * 1.7)
            .map(|width| width.max(width.round()))
            .unwrap_or(zero)
    }
}

#[derive(Clone)]
pub(crate) struct BlitzFontMetricsProvider {
    pub(crate) font_ctx: Arc<Mutex<FontContext>>,
}

impl core::fmt::Debug for BlitzFontMetricsProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "BlitzFontMetricsProvider")
    }
}

impl FontMetricsProvider for BlitzFontMetricsProvider {
    fn query_font_metrics(
        &self,
        _vertical: bool,
        font_styles: &FontStyles,
        font_size: CSSPixelLength,
        _flags: QueryFontMetricsFlags,
    ) -> FontMetrics {
        // Lock font_ctx. Explicit reborrow required for borrow checker.
        let mut font_ctx = self.font_ctx.lock().unwrap();
        let font_ctx = &mut *font_ctx;

        // Query fontique for the font that matches the font styles
        let mut query = query_for_font_styles(font_ctx, font_styles);
        // let fb_script = crate::swash_convert::script_to_fontique(script);
        // let fb_language = locale.and_then(crate::swash_convert::locale_to_fontique);
        // query.set_fallbacks(fontique::FallbackKey::new(fb_script, fb_language.as_ref()));

        let variations = stylo_to_parley::font_variations(&font_styles.font_variation_settings);
        // let features = self.rcx.features(style.font_features).unwrap_or(&[]);

        // fn name_of(font_ref: &skrifa::FontRef) -> String {
        //     use skrifa::string::StringId;
        //     font_ref
        //         .localized_strings(StringId::POSTSCRIPT_NAME)
        //         .english_or_first()
        //         .unwrap()
        //         .chars()
        //         .collect()
        // }

        fn metrics_of(
            query: &mut Query,
            ch: char,
            font_size: Size,
            variations: &[FontVariation],
        ) -> Option<(f32, Option<f32>, Option<f32>, Option<f32>)> {
            let font = find_font_for(query, ch)?;
            let font_ref = skrifa::FontRef::from_index(font.blob.as_ref(), font.index).ok()?;
            let location = font_ref.axes().location(
                font.synthesis.variation_settings().iter().copied().chain(
                    variations
                        .iter()
                        .map(|v| (skrifa::Tag::from_be_bytes(v.tag.to_bytes()), v.value)),
                ),
            );
            let location_ref = LocationRef::from(&location);
            let metrics = Metrics::new(&font_ref, font_size, location_ref);
            // Skrifa reports `descent` as negative below the baseline (matching OpenType
            // hhea/OS/2 typo metrics), so `ascent - descent + leading` yields the font's
            // natural `line-height: normal` metric used by Parley and CSS `lh`/`rlh` units.
            let natural_lh = metrics.ascent - metrics.descent + metrics.leading;
            let line_height = (natural_lh.is_finite() && natural_lh > 0.0).then_some(natural_lh);
            Some((metrics.ascent, metrics.x_height, metrics.cap_height, line_height))
        }

        let zero_advance =
            advance_of(&mut query, '0', font_size.px(), &variations).map(|metrics| metrics.0);
        let ic_advance = advance_of(&mut query, '\u{6C34}', font_size.px(), &variations)
            .map(|metrics| metrics.0);
        let (ascent, x_height, cap_height, line_height) =
            metrics_of(&mut query, ' ', Size::new(font_size.px()), &variations)
                .unwrap_or((0.0, None, None, None));

        FontMetrics {
            ascent: CSSPixelLength::new(ascent),
            line_height: line_height.map(CSSPixelLength::new),
            x_height: x_height.filter(|xh| *xh != 0.0).map(CSSPixelLength::new),
            cap_height: cap_height.map(CSSPixelLength::new),
            zero_advance_measure: zero_advance.map(CSSPixelLength::new),
            ic_width: ic_advance.map(CSSPixelLength::new),
            script_percent_scale_down: None,
            script_script_percent_scale_down: None,
        }
    }

    fn base_size_for_generic(
        &self,
        generic: style::values::computed::font::GenericFontFamily,
    ) -> style::values::computed::Length {
        let size = match generic {
            style::values::computed::font::GenericFontFamily::Monospace => 13.0,
            _ => 16.0,
        };
        style::values::computed::Length::from(Au::from_f32_px(size))
    }
}
