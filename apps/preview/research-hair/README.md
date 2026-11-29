# wWavy hair study

The research preview uses Cem Yuksel's wWavy curves and the matching head, eyes and textures by Murat Afshar. The author permits personal or research use of the hair files and requests a link with published results. Keep the downloaded and converted assets local. The source page does not establish a general-purpose redistribution license for the model bundle. [Models, attribution, terms and format](https://www.cemyuksel.com/research/hairmodels/)

Run these commands from the Engine root with Python 3 and curl available.

```sh
python3 apps/preview/research-hair/prepare.py
pnpm --dir apps/preview dev:hair-study
```

Preparation checks both archive digests and writes the generated meshes and textures under the ignored `generated/` directory. Restart an existing preview after preparation. The original wWavy hairstyle contains 50,000 curves with 49 points each. This portrait keeps every fourth curve and every second point, retaining 12,500 ribbons and 600,000 hair triangles. The ribbon width tapers towards the tip. Each vertex carries the original curve's root-to-tip direction estimated from adjacent samples. The strips face the portrait camera in the front view and reverse with the head in the rear view. A deterministic vertex tint varies between strands and darkens the roots. The original 50,000 root positions also drive a scalp tint on the head mesh so the reduced curve density does not expose uniformly pink patches between locks. Both lighting models share this tint.

Compare `hair-study` with `hair-study-base` (Default Lit with anisotropy 0.9) under side light. Under back light compare `hair-study` with `hair-study-no-backlit`. Each comparison shares the portrait, coverage, camera, lights, pigment and roughness. The original procedural ponytail remains available as `hair` for the procedural regression fixture.
