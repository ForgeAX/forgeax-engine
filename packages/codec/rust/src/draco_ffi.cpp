#include "draco/attributes/geometry_attribute.h"
#include "draco/attributes/point_attribute.h"
#include "draco/compression/decode.h"
#include "draco/core/decoder_buffer.h"
#include "draco/mesh/mesh.h"
#include "draco/point_cloud/point_cloud.h"

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace {

size_t align4(size_t n) {
    return (n + 3u) & ~size_t(3u);
}

uint32_t default_out_type_for_draco(draco::DataType dt) {
    switch (dt) {
        case draco::DT_INT8: return 1;
        case draco::DT_INT16: return 2;
        case draco::DT_INT32: return 3;
        case draco::DT_UINT8: return 4;
        case draco::DT_UINT16: return 5;
        case draco::DT_UINT32: return 6;
        default: return 0; // Float32
    }
}

const char* default_name_for_attr(draco::GeometryAttribute::Type t, int tex_idx, int gen_idx, std::string& tmp) {
    switch (t) {
        case draco::GeometryAttribute::POSITION: return "position";
        case draco::GeometryAttribute::NORMAL: return "normal";
        case draco::GeometryAttribute::COLOR: return "color";
        case draco::GeometryAttribute::TEX_COORD:
            if (tex_idx == 0) return "uv";
            tmp = "uv" + std::to_string(tex_idx);
            return tmp.c_str();
        default:
            tmp = "generic_" + std::to_string(gen_idx);
            return tmp.c_str();
    }
}

template <typename T>
void extract_typed_attribute(
    const draco::PointAttribute* attr,
    uint32_t num_points,
    std::vector<uint8_t>& blob
) {
    const int8_t num_comps = attr->num_components();
    const size_t total_elems = static_cast<size_t>(num_points) * static_cast<size_t>(num_comps);
    const size_t start = blob.size();
    blob.resize(start + total_elems * sizeof(T));
    T* dst = reinterpret_cast<T*>(blob.data() + start);
    std::vector<T> tmp(static_cast<size_t>(num_comps));
    for (draco::PointIndex pi(0); pi < draco::PointIndex(num_points); ++pi) {
        const draco::AttributeValueIndex avi = attr->mapped_index(pi);
        if (!attr->ConvertValue<T>(avi, num_comps, tmp.data())) {
            std::memset(dst, 0, static_cast<size_t>(num_comps) * sizeof(T));
        } else {
            std::memcpy(dst, tmp.data(), static_cast<size_t>(num_comps) * sizeof(T));
        }
        dst += num_comps;
    }
}

} // namespace

extern "C" {

// Requested attribute descriptor passed from Rust -> C++.
struct ForgeaxDracoAttrReq {
    const char* name;
    int32_t attr_id;     // unique_id when use_unique_ids=1, else GeometryAttribute::Type enum
    uint32_t out_type;   // 0=f32, 1=i8, 2=i16, 3=i32, 4=u8, 5=u16, 6=u32
};

struct ForgeaxDracoAttrOut {
    char name[64];
    uint32_t item_size;
    uint32_t out_type;   // 0=f32, 1=i8, 2=i16, 3=i32, 4=u8, 5=u16, 6=u32
    uint32_t normalized; // 0 or 1
    uint32_t byte_offset;
    uint32_t byte_length;
};

struct ForgeaxDracoResult {
    int32_t ok;
    uint32_t num_points;
    uint32_t num_indices;
    uint32_t index_is_u32;
    uint32_t index_byte_offset;
    uint32_t index_byte_length;
    uint32_t attr_count;
    ForgeaxDracoAttrOut* attrs;
    uint8_t* data;
    size_t data_len;
};

void forgeax_draco_free_result(ForgeaxDracoResult* res) {
    if (!res) return;
    if (res->attrs) {
        std::free(res->attrs);
        res->attrs = nullptr;
    }
    if (res->data) {
        std::free(res->data);
        res->data = nullptr;
    }
    res->attr_count = 0;
    res->data_len = 0;
}

int32_t forgeax_draco_decode(
    const uint8_t* input_bytes,
    size_t input_len,
    uint32_t use_unique_ids,
    const ForgeaxDracoAttrReq* reqs,
    size_t req_count,
    ForgeaxDracoResult* out_res
) {
    if (!out_res) return -1;
    std::memset(out_res, 0, sizeof(ForgeaxDracoResult));
    if (!input_bytes || input_len == 0) return -2;

    draco::DecoderBuffer buffer;
    buffer.Init(reinterpret_cast<const char*>(input_bytes), input_len);

    auto type_status = draco::Decoder::GetEncodedGeometryType(&buffer);
    if (!type_status.ok()) return -3;

    draco::Decoder decoder;
    std::unique_ptr<draco::Mesh> mesh;
    std::unique_ptr<draco::PointCloud> pc_owned;
    const draco::PointCloud* geom = nullptr;

    if (type_status.value() == draco::TRIANGULAR_MESH) {
        auto mesh_status = decoder.DecodeMeshFromBuffer(&buffer);
        if (!mesh_status.ok()) return -4;
        mesh = std::move(mesh_status).value();
        geom = mesh.get();
    } else if (type_status.value() == draco::POINT_CLOUD) {
        auto pc_status = decoder.DecodePointCloudFromBuffer(&buffer);
        if (!pc_status.ok()) return -5;
        pc_owned = std::move(pc_status).value();
        geom = pc_owned.get();
    } else {
        return -6;
    }

    const uint32_t num_points = geom->num_points();
    std::vector<uint8_t> blob;
    std::vector<ForgeaxDracoAttrOut> attr_outs;

    // 1. Extract index buffer for triangular meshes.
    uint32_t num_indices = 0;
    uint32_t index_is_u32 = 0;
    uint32_t index_byte_offset = 0;
    uint32_t index_byte_length = 0;
    if (mesh) {
        const uint32_t num_faces = mesh->num_faces();
        num_indices = num_faces * 3u;
        index_is_u32 = (num_points > 65535u) ? 1u : 0u;
        index_byte_offset = 0;
        if (index_is_u32) {
            index_byte_length = num_indices * 4u;
            blob.resize(index_byte_length);
            uint32_t* idx_dst = reinterpret_cast<uint32_t*>(blob.data());
            for (draco::FaceIndex fi(0); fi < draco::FaceIndex(num_faces); ++fi) {
                const auto& face = mesh->face(fi);
                idx_dst[0] = face[0].value();
                idx_dst[1] = face[1].value();
                idx_dst[2] = face[2].value();
                idx_dst += 3;
            }
        } else {
            index_byte_length = num_indices * 2u;
            blob.resize(index_byte_length);
            uint16_t* idx_dst = reinterpret_cast<uint16_t*>(blob.data());
            for (draco::FaceIndex fi(0); fi < draco::FaceIndex(num_faces); ++fi) {
                const auto& face = mesh->face(fi);
                idx_dst[0] = static_cast<uint16_t>(face[0].value());
                idx_dst[1] = static_cast<uint16_t>(face[1].value());
                idx_dst[2] = static_cast<uint16_t>(face[2].value());
                idx_dst += 3;
            }
        }
    }

    auto append_attr = [&](const char* name, const draco::PointAttribute* attr, uint32_t out_type) {
        if (!attr || !name || attr->num_components() <= 0) return;
        const size_t aligned = align4(blob.size());
        if (aligned > blob.size()) blob.resize(aligned, 0);
        const size_t start = blob.size();
        switch (out_type) {
            case 1: extract_typed_attribute<int8_t>(attr, num_points, blob); break;
            case 2: extract_typed_attribute<int16_t>(attr, num_points, blob); break;
            case 3: extract_typed_attribute<int32_t>(attr, num_points, blob); break;
            case 4: extract_typed_attribute<uint8_t>(attr, num_points, blob); break;
            case 5: extract_typed_attribute<uint16_t>(attr, num_points, blob); break;
            case 6: extract_typed_attribute<uint32_t>(attr, num_points, blob); break;
            default: extract_typed_attribute<float>(attr, num_points, blob); out_type = 0; break;
        }
        ForgeaxDracoAttrOut meta{};
        std::strncpy(meta.name, name, sizeof(meta.name) - 1);
        meta.item_size = static_cast<uint32_t>(attr->num_components());
        meta.out_type = out_type;
        meta.normalized = attr->normalized() ? 1u : 0u;
        meta.byte_offset = static_cast<uint32_t>(start);
        meta.byte_length = static_cast<uint32_t>(blob.size() - start);
        attr_outs.push_back(meta);
    };

    // 2. Extract requested attributes (or all attributes when req_count == 0).
    if (reqs && req_count > 0) {
        for (size_t i = 0; i < req_count; ++i) {
            const auto& r = reqs[i];
            const draco::PointAttribute* attr = nullptr;
            if (use_unique_ids) {
                attr = geom->GetAttributeByUniqueId(static_cast<uint32_t>(r.attr_id));
            } else {
                const int32_t aid = geom->GetNamedAttributeId(
                    static_cast<draco::GeometryAttribute::Type>(r.attr_id));
                if (aid >= 0) attr = geom->attribute(aid);
            }
            if (attr) {
                append_attr(r.name, attr, r.out_type);
            }
        }
    } else {
        int tex_idx = 0;
        int gen_idx = 0;
        std::string tmp_name;
        for (int32_t i = 0; i < geom->num_attributes(); ++i) {
            const draco::PointAttribute* attr = geom->attribute(i);
            const auto atype = attr->attribute_type();
            const char* name = default_name_for_attr(atype, tex_idx, gen_idx, tmp_name);
            if (atype == draco::GeometryAttribute::TEX_COORD) ++tex_idx;
            else if (atype == draco::GeometryAttribute::GENERIC) ++gen_idx;
            append_attr(name, attr, default_out_type_for_draco(attr->data_type()));
        }
    }

    auto* attrs_buf = static_cast<ForgeaxDracoAttrOut*>(
        std::malloc(sizeof(ForgeaxDracoAttrOut) * (attr_outs.empty() ? 1 : attr_outs.size()))
    );
    uint8_t* data_buf = static_cast<uint8_t*>(
        std::malloc(blob.empty() ? 1 : blob.size())
    );
    if (!attrs_buf || !data_buf) {
        std::free(attrs_buf);
        std::free(data_buf);
        return -7;
    }
    if (!attr_outs.empty()) {
        std::memcpy(attrs_buf, attr_outs.data(), sizeof(ForgeaxDracoAttrOut) * attr_outs.size());
    }
    if (!blob.empty()) {
        std::memcpy(data_buf, blob.data(), blob.size());
    }

    out_res->ok = 1;
    out_res->num_points = num_points;
    out_res->num_indices = num_indices;
    out_res->index_is_u32 = index_is_u32;
    out_res->index_byte_offset = index_byte_offset;
    out_res->index_byte_length = index_byte_length;
    out_res->attr_count = static_cast<uint32_t>(attr_outs.size());
    out_res->attrs = attrs_buf;
    out_res->data = data_buf;
    out_res->data_len = blob.size();
    return 0;
}

} // extern "C"
