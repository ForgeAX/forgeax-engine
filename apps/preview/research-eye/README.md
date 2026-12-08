# U2Eyes material study

Prepare the eye and eyelids from the research authors, then start the material studio.

```sh
python3 apps/preview/research-eye/prepare.py
pnpm --dir apps/preview dev:eye-study
```

The default view looks across the eye at 52 degrees under side lighting. Click **Show Default Lit** and **Show Eye** to blink between the two materials on the same eye without reloading. Watch the right edge of the dark pupil relative to the stationary white corneal highlight. At this angle the Eye pupil appears wider. Frontal lighting and a frontal camera provide a low-difference control. Choose grazing light separately to examine how the iris responds to the direction of illumination.

Both models use the same registered eye and eyelid geometry. The stock surface expects local +Z toward the pupil and a circular iris on UV0. The author texture places its iris at (0.5, 0.5) with radius 0.1414. Choose Oblique and change to zero depth to isolate iris displacement under a fixed corneal highlight. Front and Side select light direction independently of camera angle.

The source is U2Eyes by Sonia Porta, Benoit Bossavit, Rafael Cabeza, Andoni Larumbe-Bergera, Gonzalo Garde and Arantxa Villanueva (ICCV 2019 OpenEDS workshop), based on UnityEyes. The optional study downloads eyeball.3ds, eye_region.3ds, eyeball_green.png and f01_color.png from revision a0633fb49bde4cd693b22de760ba220f8300faaf. The converter rotates and scales the original meshes, rebuilds smooth normals and converts UV coordinates to glTF. The source assets and adapted study assets carry CC BY-NC-SA 4.0. Generated files stay local. [Authors and citation](https://github.com/benoit-bossavit/U2Eyes/tree/a0633fb49bde4cd693b22de760ba220f8300faaf) · [License](https://creativecommons.org/licenses/by-nc-sa/4.0/)

To reproduce the live material switch and the two camera controls, run the check with the URL printed by Vite and an output directory outside the checkout. Each newly loaded scene presents 60 ready frames. The live switch presents three ready frames after each material change. At 1000 by 800 the check measures the pupil chord at its center row and the centroid of the corneal catchlight.

```sh
node apps/preview/research-eye/verify.mjs http://localhost:5173 /tmp/eye-frames
```
