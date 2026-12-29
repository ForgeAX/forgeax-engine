import { ueCloudWeather } from '../assets/references.ts';

type WeatherValues = (typeof ueCloudWeather)[number]['values'];

export type Vec3 = readonly [number, number, number];
export type Vec4 = readonly [number, number, number, number];

/**
 * 1:1 replication of `FCloudShapeKeyframe` from
 * `CloudDemo/Source/CloudDemo/CloudDemoPlayerController.h:L37-L67` and
 * `CloudDemoPlayerController.cpp:L191-L342`.
 */
export interface CloudShapeKeyframe {
  readonly hour: number;
  readonly shortName: string;
  readonly cloudTypeName: string;
  readonly values: {
    readonly [K in keyof WeatherValues]: WeatherValues[K] extends number ? number : Vec4;
  };
  readonly layerBottom: number;
  readonly layerHeight: number;
  readonly stratocumulusSampleWeight: number;
  // Multipliers relative to untouched noon SunSky scene
  readonly cloudLight: Vec3;
  readonly skyLuminance: Vec3;
  readonly mieScale: number;
  readonly rayleighScale: number;
  readonly lightTint: Vec3;
  readonly lightIntensity: number;
  readonly skyIntensity: number;
  readonly lightPathHour: number;
}

const NOON_DEFAULTS = {
  layerBottom: 5.0,
  layerHeight: 10.0,
  stratocumulusSampleWeight: 0.0,
  cloudLight: [1.0, 1.0, 1.0] as Vec3,
  skyLuminance: [1.0, 1.0, 1.0] as Vec3,
  mieScale: 1.0,
  rayleighScale: 1.0,
  lightTint: [1.0, 1.0, 1.0] as Vec3,
  lightIntensity: 1.0,
  skyIntensity: 1.0,
  lightPathHour: 12.0,
};

const freezeKeyframe = (kf: CloudShapeKeyframe): CloudShapeKeyframe => Object.freeze(kf);

export const TIME_KEYFRAMES: readonly CloudShapeKeyframe[] = Object.freeze([
  // 0: 07:24 清晨轻薄层积云
  freezeKeyframe({
    ...ueCloudWeather[0],
    lightPathHour: 7.52,
    shortName: '清晨',
    cloudTypeName: '清晨轻薄层积云',
    layerBottom: 5.9,
    layerHeight: 2.25,
    stratocumulusSampleWeight: 1.0,
    cloudLight: [1.62, 1.55, 0.85],
    skyLuminance: [0.99, 1.05, 1.2],
    mieScale: 1.27,
    rayleighScale: 0.94,
    lightTint: [1.0, 1.0, 0.95],
    lightIntensity: 1.04,
    skyIntensity: 1.06,
  }),
  // 1: 12:00 正午原版基线积云
  freezeKeyframe({
    ...NOON_DEFAULTS,
    ...ueCloudWeather[1],
    shortName: '正午',
    cloudTypeName: '正午原版基线积云',
  }),
  // 2: 15:36 下午高耸层积云
  freezeKeyframe({
    ...ueCloudWeather[2],
    lightPathHour: 15.6,
    shortName: '下午',
    cloudTypeName: '下午高耸层积云',
    layerBottom: 4.9,
    layerHeight: 8.0,
    stratocumulusSampleWeight: 0.0,
    cloudLight: [1.3, 1.26, 1.2],
    skyLuminance: [0.6, 0.82, 1.05],
    mieScale: 0.34,
    rayleighScale: 1.01,
    lightTint: [1.0, 0.99, 0.98],
    lightIntensity: 1.0,
    skyIntensity: 1.0,
  }),
  // 3: 18:21 黄昏厚重层积云
  freezeKeyframe({
    ...ueCloudWeather[3],
    lightPathHour: 18.19,
    shortName: '黄昏',
    cloudTypeName: '黄昏厚重层积云',
    layerBottom: 4.5,
    layerHeight: 9.2,
    stratocumulusSampleWeight: 1.0,
    cloudLight: [2.06, 1.26, 0.53],
    skyLuminance: [0.76, 0.7, 1.03],
    mieScale: 1.18,
    rayleighScale: 1.06,
    lightTint: [1.0, 0.83, 0.7],
    lightIntensity: 1.03,
    skyIntensity: 0.85,
  }),
  // 4: 22:00 深夜银蓝月云
  freezeKeyframe({
    ...ueCloudWeather[4],
    lightPathHour: 15.75,
    shortName: '深夜',
    cloudTypeName: '深夜银蓝月云',
    layerBottom: 5.2,
    layerHeight: 6.5,
    stratocumulusSampleWeight: 0.0,
    cloudLight: [2.24, 2.12, 1.94],
    skyLuminance: [0.59, 0.67, 1.04],
    mieScale: 0.38,
    rayleighScale: 0.88,
    lightTint: [0.47, 0.65, 1.0],
    lightIntensity: 0.061,
    skyIntensity: 5.1,
  }),
]);

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function lerp4(a: Vec4, b: Vec4, t: number): Vec4 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t), lerp(a[3], b[3], t)];
}

function smoothStep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function blendCloudKeys(
  a: CloudShapeKeyframe,
  b: CloudShapeKeyframe,
  alpha: number,
): CloudShapeKeyframe {
  if (alpha <= 0) return a;
  if (alpha >= 1) return b;
  return {
    hour: lerp(a.hour, b.hour, alpha),
    shortName: alpha < 0.5 ? a.shortName : b.shortName,
    cloudTypeName: alpha < 0.5 ? a.cloudTypeName : b.cloudTypeName,
    values: {
      Layout_CloudType: lerp4(a.values.Layout_CloudType, b.values.Layout_CloudType, alpha),
      Layout_CloudPerTypeScale: lerp4(
        a.values.Layout_CloudPerTypeScale,
        b.values.Layout_CloudPerTypeScale,
        alpha,
      ),
      Layout_CloudGlobalScale: lerp(
        a.values.Layout_CloudGlobalScale,
        b.values.Layout_CloudGlobalScale,
        alpha,
      ),
      Layout_GlobalTexturePlacement: lerp4(
        a.values.Layout_GlobalTexturePlacement,
        b.values.Layout_GlobalTexturePlacement,
        alpha,
      ),
      Noise1_Coordinates: lerp4(a.values.Noise1_Coordinates, b.values.Noise1_Coordinates, alpha),
      Noise2_Coordinates: lerp4(a.values.Noise2_Coordinates, b.values.Noise2_Coordinates, alpha),
      Cloud_GlobalCoverage: lerp(
        a.values.Cloud_GlobalCoverage,
        b.values.Cloud_GlobalCoverage,
        alpha,
      ),
      Cloud_GlobalDensity: lerp(a.values.Cloud_GlobalDensity, b.values.Cloud_GlobalDensity, alpha),
      Noise_Strength: lerp4(a.values.Noise_Strength, b.values.Noise_Strength, alpha),
      Noise_Bias: lerp4(a.values.Noise_Bias, b.values.Noise_Bias, alpha),
      Phase_Controls: lerp4(a.values.Phase_Controls, b.values.Phase_Controls, alpha),
      Multiscatter_Controls: lerp4(
        a.values.Multiscatter_Controls,
        b.values.Multiscatter_Controls,
        alpha,
      ),
      Cloud_AlbedoColor: lerp4(a.values.Cloud_AlbedoColor, b.values.Cloud_AlbedoColor, alpha),
    },
    layerBottom: lerp(a.layerBottom, b.layerBottom, alpha),
    layerHeight: lerp(a.layerHeight, b.layerHeight, alpha),
    stratocumulusSampleWeight: lerp(
      a.stratocumulusSampleWeight,
      b.stratocumulusSampleWeight,
      alpha,
    ),
    cloudLight: lerp3(a.cloudLight, b.cloudLight, alpha),
    skyLuminance: lerp3(a.skyLuminance, b.skyLuminance, alpha),
    mieScale: lerp(a.mieScale, b.mieScale, alpha),
    rayleighScale: lerp(a.rayleighScale, b.rayleighScale, alpha),
    lightTint: lerp3(a.lightTint, b.lightTint, alpha),
    lightIntensity: lerp(a.lightIntensity, b.lightIntensity, alpha),
    skyIntensity: lerp(a.skyIntensity, b.skyIntensity, alpha),
    lightPathHour: lerp(a.lightPathHour, b.lightPathHour, alpha),
  };
}

/**
 * Exact replication of `ACloudDemoPlayerController::EvaluateCloudShapeForHour`
 * (`CloudDemoPlayerController.cpp:L458-L496`).
 */
export function evaluateCloudShapeForHour(hour: number): CloudShapeKeyframe {
  let wrapped = hour % 24;
  if (wrapped < 0) wrapped += 24;

  let next = 0;
  while (next < TIME_KEYFRAMES.length && TIME_KEYFRAMES[next].hour < wrapped) {
    next++;
  }
  if (next < TIME_KEYFRAMES.length && TIME_KEYFRAMES[next].hour === wrapped) {
    return TIME_KEYFRAMES[next];
  }

  const beforeDawn = next === 0 || next === TIME_KEYFRAMES.length;
  const afterDusk = next === TIME_KEYFRAMES.length - 1;
  const a = beforeDawn ? TIME_KEYFRAMES[TIME_KEYFRAMES.length - 1] : TIME_KEYFRAMES[next - 1];
  const b = beforeDawn ? TIME_KEYFRAMES[0] : TIME_KEYFRAMES[next];

  const end = b.hour + (beforeDawn ? 24 : 0);
  const time = wrapped < a.hour ? wrapped + 24 : wrapped;
  const startBlend = beforeDawn ? end - 0.9 : a.hour;
  const endBlend = afterDusk ? a.hour + 1.15 : end;

  const blended = blendCloudKeys(a, b, smoothStep(startBlend, endBlend, time));
  const lightAlpha = smoothStep(a.hour, end, time);
  const lightPathHour =
    beforeDawn || afterDusk
      ? lerp(a.lightPathHour, b.lightPathHour, lightAlpha)
      : wrapped + lerp(a.lightPathHour - a.hour, b.lightPathHour - b.hour, lightAlpha);

  return {
    ...blended,
    hour: wrapped,
    lightPathHour,
  };
}

/**
 * Exact replication of `SetTimeOfDay` noon-convergence when `bCloudShapeLocked` is enabled
 * (`CloudDemoPlayerController.cpp:L617-L627`).
 */
export function resolveActiveCloudShape(
  sky: CloudShapeKeyframe,
  locked: boolean,
  lockedShape: CloudShapeKeyframe,
): CloudShapeKeyframe {
  if (!locked) return sky;
  const noon = TIME_KEYFRAMES[1];
  const radius = Math.min(0.25, Math.abs(lockedShape.hour - noon.hour));
  const distance = Math.abs(sky.hour - noon.hour);
  return radius > 0 ? blendCloudKeys(noon, lockedShape, smoothStep(0, radius, distance)) : noon;
}

export function getNearestTimePresetIndex(hour: number): number {
  let bestIdx = 1;
  let bestDist = 100;
  for (let i = 0; i < TIME_KEYFRAMES.length; i++) {
    let d = Math.abs(hour - TIME_KEYFRAMES[i].hour);
    d = Math.min(d, 24 - d);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function formatTimeOfDay(hour: number): string {
  let wrapped = hour % 24;
  if (wrapped < 0) wrapped += 24;
  const totalMinutes = Math.round(wrapped * 60) % (24 * 60);
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export interface SunSkyPosition {
  readonly azimuthDeg: number;
  readonly elevationDeg: number;
  readonly correctedElevationDeg: number;
  /** Direction vector pointing FROM sun TOWARD scene (ForgeaX DirectionalLight.direction, Y-up). */
  readonly lightDirectionFx: Vec3;
}

/**
 * Exact port of UE 5.10.0 `USunPositionFunctionLibrary::GetSunPosition`
 * (`Engine/Plugins/Runtime/SunPosition/Source/SunPosition/Private/SunPosition.cpp`)
 * for `SimBlank.umap`'s stock SunSky defaults (Latitude=45, Longitude=-73, TimeZone=-5, DST=true, 2019-09-21).
 */
export function evaluateSunSkyPosition(solarTimeHours: number): SunSkyPosition {
  const latitude = 45.0;
  const longitude = -73.0;
  const timeZone = -5.0;
  const dst = true;
  const year = 2019;
  const month = 9;
  const day = 21;

  const timeOffset = timeZone + (dst ? 1 : 0);
  // SunPosition.cpp:24-36,98 uses the local calendar for Julian day.
  // The time-zone correction belongs only in true solar time below.
  const jd =
    Date.UTC(year, month - 1, day, 0, 0, 0) / 86_400_000 + 2_440_587.5 + solarTimeHours / 24.0;
  const jc = (jd - 2_451_545.0) / 36_525.0;

  const rad = (d: number) => (d * Math.PI) / 180;
  const deg = (r: number) => (r * 180) / Math.PI;

  const geomMeanLong = (280.46646 + jc * (36000.76983 + jc * 0.0003032)) % 360;
  const geomMeanAnom = 357.52911 + jc * (35999.05029 - 0.0001537 * jc);
  const ecc = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc);

  const eqCtr =
    Math.sin(rad(geomMeanAnom)) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) +
    Math.sin(rad(2 * geomMeanAnom)) * (0.019993 - 0.000101 * jc) +
    Math.sin(rad(3 * geomMeanAnom)) * 0.000289;
  const trueLong = geomMeanLong + eqCtr;
  const appLong = trueLong - 0.00569 - 0.00478 * Math.sin(rad(125.04 - 1934.136 * jc));
  const meanObliq = 23 + (26 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60) / 60;
  const obliqCorr = meanObliq + 0.00256 * Math.cos(rad(125.04 - 1934.136 * jc));
  const declin = Math.asin(Math.sin(rad(obliqCorr)) * Math.sin(rad(appLong)));

  const varY = Math.tan(rad(obliqCorr) / 2) ** 2;
  const eqTime =
    4 *
    deg(
      varY * Math.sin(2 * rad(geomMeanLong)) -
        2 * ecc * Math.sin(rad(geomMeanAnom)) +
        4 * ecc * varY * Math.sin(rad(geomMeanAnom)) * Math.cos(2 * rad(geomMeanLong)) -
        0.5 * varY * varY * Math.sin(4 * rad(geomMeanLong)) -
        1.25 * ecc * ecc * Math.sin(2 * rad(geomMeanAnom)),
    );

  const tst =
    (((solarTimeHours * 60 + eqTime + 4 * longitude - 60 * timeOffset) % 1440) + 1440) % 1440;
  const hourAngleDeg = tst / 4 - 180;

  const latRad = rad(latitude);
  const cosZenith = Math.min(
    1,
    Math.max(
      -1,
      Math.sin(latRad) * Math.sin(declin) +
        Math.cos(latRad) * Math.cos(declin) * Math.cos(rad(hourAngleDeg)),
    ),
  );
  const zenithRad = Math.acos(cosZenith);
  const elevationDeg = 90 - deg(zenithRad);

  // Atmospheric refraction correction (`SunPosition.cpp:L113-L133`)
  let refractionDeg = 0;
  if (elevationDeg > 85) {
    refractionDeg = 0;
  } else if (elevationDeg > 5) {
    const t = Math.tan(rad(elevationDeg));
    refractionDeg = (58.1 / t - 0.07 / t ** 3 + 0.000086 / t ** 5) / 3600;
  } else if (elevationDeg > -0.575) {
    refractionDeg =
      (1735 +
        elevationDeg *
          (-518.2 + elevationDeg * (103.4 + elevationDeg * (-12.79 + elevationDeg * 0.711)))) /
      3600;
  } else {
    refractionDeg = -20.772 / Math.tan(rad(elevationDeg)) / 3600;
  }
  const correctedElevationDeg = elevationDeg + refractionDeg;

  const azCos = Math.min(
    1,
    Math.max(
      -1,
      (Math.sin(latRad) * Math.cos(zenithRad) - Math.sin(declin)) /
        Math.max(1e-8, Math.cos(latRad) * Math.sin(zenithRad)),
    ),
  );
  const tmp = deg(Math.acos(azCos));
  const azimuthDeg = hourAngleDeg > 0 ? (tmp + 180) % 360 : (540 - tmp) % 360;

  // UE5 SunSky maps North=-Y, East=+X -> yaw toward sun in UE5 XY plane is (azimuth - 90) deg.
  // ForgeaX Y-up coordinate mapping: (X_fx, Y_fx, Z_fx) = (X_ue, Z_ue, Y_ue).
  // DirectionalLight.direction points FROM light TOWARD scene (-dirToSun).
  const elevRad = rad(correctedElevationDeg);
  const yawToSunRad = rad(azimuthDeg - 90);
  const cosEl = Math.cos(elevRad);
  const dirToSunFx: Vec3 = [
    cosEl * Math.cos(yawToSunRad),
    Math.sin(elevRad),
    cosEl * Math.sin(yawToSunRad),
  ];

  return {
    azimuthDeg,
    elevationDeg,
    correctedElevationDeg,
    lightDirectionFx: [-dirToSunFx[0], -dirToSunFx[1], -dirToSunFx[2]],
  };
}
