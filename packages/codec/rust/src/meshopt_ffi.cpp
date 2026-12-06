#include "meshoptimizer.h"

#include <cstddef>
#include <cstdint>

extern "C" {

// Mode:
//   0 = ATTRIBUTES / VERTEX
//   1 = TRIANGLES / INDEX
//   2 = INDICES / SEQUENCE
// Filter:
//   0 = NONE
//   1 = OCTAHEDRAL
//   2 = QUATERNION
//   3 = EXPONENTIAL
int32_t forgeax_meshopt_decode(
    uint32_t mode,
    uint32_t filter,
    size_t count,
    size_t stride,
    const uint8_t* src,
    size_t src_len,
    uint8_t* dst,
    size_t dst_len
) {
    if (!src || !dst || count == 0 || stride == 0) return -1;
    if (count > dst_len / stride) return -2;

    int rc = -3;
    switch (mode) {
        case 0:
            rc = meshopt_decodeVertexBuffer(dst, count, stride, src, src_len);
            break;
        case 1:
            rc = meshopt_decodeIndexBuffer(dst, count, stride, src, src_len);
            break;
        case 2:
            rc = meshopt_decodeIndexSequence(dst, count, stride, src, src_len);
            break;
        default:
            return -4;
    }
    if (rc != 0) return rc;

    switch (filter) {
        case 0:
            break;
        case 1:
            meshopt_decodeFilterOct(dst, count, stride);
            break;
        case 2:
            meshopt_decodeFilterQuat(dst, count, stride);
            break;
        case 3:
            meshopt_decodeFilterExp(dst, count, stride);
            break;
        default:
            return -5;
    }
    return 0;
}

} // extern "C"
