#include "basisu_transcoder.h"

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <vector>

extern "C" {

struct ForgeaxKtx2MipInfo {
    uint32_t level;
    uint32_t width;
    uint32_t height;
    uint32_t byte_offset;
    uint32_t byte_length;
};

struct ForgeaxKtx2Result {
    int32_t ok;
    uint32_t width;
    uint32_t height;
    uint32_t level_count;
    uint32_t is_srgb;
    uint32_t has_alpha;
    uint8_t* data;
    size_t data_len;
    ForgeaxKtx2MipInfo* mips;
};

void forgeax_basis_init(void) {
    basist::basisu_transcoder_init();
}

void forgeax_basis_free_result(ForgeaxKtx2Result* res) {
    if (!res) return;
    if (res->data) {
        std::free(res->data);
        res->data = nullptr;
    }
    if (res->mips) {
        std::free(res->mips);
        res->mips = nullptr;
    }
    res->data_len = 0;
    res->level_count = 0;
}

int32_t forgeax_basis_transcode_ktx2(
    const uint8_t* input_bytes,
    size_t input_len,
    uint32_t target_tf_enum,
    ForgeaxKtx2Result* out_res
) {
    if (!out_res) return -1;
    std::memset(out_res, 0, sizeof(ForgeaxKtx2Result));
    if (!input_bytes || input_len == 0 || input_len > 0x7FFFFFFFu) {
        return -2;
    }

    basist::ktx2_transcoder tc;
    if (!tc.init(input_bytes, static_cast<uint32_t>(input_len))) {
        return -3;
    }
    if (!tc.start_transcoding()) {
        return -4;
    }

    const auto fmt = static_cast<basist::transcoder_texture_format>(target_tf_enum);
    const bool is_uncompressed = basist::basis_transcoder_format_is_uncompressed(fmt);
    const uint32_t bytes_per_unit = is_uncompressed
        ? basist::basis_get_uncompressed_bytes_per_pixel(fmt)
        : basist::basis_get_bytes_per_block_or_pixel(fmt);
    if (bytes_per_unit == 0) {
        return -5;
    }

    const uint32_t levels = tc.get_levels();
    if (levels == 0 || levels > 32) {
        return -6;
    }

    std::vector<ForgeaxKtx2MipInfo> mip_infos;
    mip_infos.reserve(levels);
    size_t total_bytes = 0;
    std::vector<uint32_t> mip_units(levels, 0);
    std::vector<uint32_t> mip_row_pitch(levels, 0);

    for (uint32_t level = 0; level < levels; ++level) {
        basist::ktx2_image_level_info info;
        if (!tc.get_image_level_info(info, level, 0, 0)) {
            return -7;
        }
        const uint32_t units = is_uncompressed
            ? (info.m_orig_width * info.m_orig_height)
            : info.m_total_blocks;
        const size_t level_bytes = static_cast<size_t>(units) * static_cast<size_t>(bytes_per_unit);
        mip_infos.push_back(ForgeaxKtx2MipInfo{
            level,
            info.m_orig_width,
            info.m_orig_height,
            static_cast<uint32_t>(total_bytes),
            static_cast<uint32_t>(level_bytes),
        });
        mip_units[level] = units;
        mip_row_pitch[level] = is_uncompressed ? info.m_orig_width : info.m_num_blocks_x;
        total_bytes += level_bytes;
    }

    uint8_t* data_buf = static_cast<uint8_t*>(std::malloc(total_bytes > 0 ? total_bytes : 1));
    if (!data_buf) {
        return -8;
    }

    for (uint32_t level = 0; level < levels; ++level) {
        const auto& mi = mip_infos[level];
        if (!tc.transcode_image_level(
                level,
                0,
                0,
                data_buf + mi.byte_offset,
                mip_units[level],
                fmt,
                0,
                mip_row_pitch[level],
                mi.height)) {
            std::free(data_buf);
            return -9;
        }
    }

    auto* mips_buf = static_cast<ForgeaxKtx2MipInfo*>(
        std::malloc(sizeof(ForgeaxKtx2MipInfo) * levels)
    );
    if (!mips_buf) {
        std::free(data_buf);
        return -10;
    }
    std::memcpy(mips_buf, mip_infos.data(), sizeof(ForgeaxKtx2MipInfo) * levels);

    out_res->ok = 1;
    out_res->width = tc.get_width();
    out_res->height = tc.get_height();
    out_res->level_count = levels;
    out_res->is_srgb = tc.is_srgb() ? 1u : 0u;
    out_res->has_alpha = tc.get_has_alpha() ? 1u : 0u;
    out_res->data = data_buf;
    out_res->data_len = total_bytes;
    out_res->mips = mips_buf;
    return 0;
}

} // extern "C"
