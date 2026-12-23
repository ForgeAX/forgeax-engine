import {
  type RuntimeFormField,
  type RuntimeFormFields,
  readRuntimeFormFields,
  runtimeForm,
} from '../../runtime-form';

type Form = ReturnType<typeof runtimeForm>;
type Control = {
  source: string;
  field: string;
  label: string;
  help?: string;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  slider?: boolean;
  inputType?: 'color';
  choices?: readonly string[];
  choiceLabels?: Readonly<Record<string, string>>;
  decaySeconds?: boolean;
};
const controls: Record<string, readonly Control[]> = {
  performance: [
    {
      source: '质量负载与探针数量',
      field: 'tessellationFactor',
      label: '水面细分',
      min: 3,
      max: 8,
      step: 1,
      slider: true,
      help: '提高几何密度；松手后重新配置。',
    },
    {
      source: '质量负载与探针数量',
      field: 'waterInfoResolution',
      label: '水域信息纹理',
      unit: 'px',
      choices: ['256', '512', '1024', '2048'],
      help: '更高分辨率提高岸线信息精度。',
    },
    {
      source: '质量负载与探针数量',
      field: 'localResolution',
      label: '局部波场分辨率',
      unit: 'px',
      choices: ['128', '256', '512'],
      help: '影响局部波计算成本；松手后重新配置。',
    },
  ],
  sea: [
    {
      source: '当前海面观感',
      field: 'clarityPercent',
      label: '水体通透程度',
      unit: '%',
      min: 1,
      max: 99,
      step: 1,
      slider: true,
      help: '5 m 光程的透射比例；按指数规律联动吸收与散射，保留当前水色比例。',
    },
    {
      source: '当前海面观感',
      field: 'waterRoughness',
      label: '表面磨砂程度',
      min: 0,
      max: 1,
      step: 0.01,
      slider: true,
      help: '低值形成清晰高光与倒影，高值使水面更柔和。',
    },
    {
      source: '当前海面观感',
      field: 'waterSpecular',
      label: '反光强度',
      min: 0,
      max: 1,
      step: 0.01,
      slider: true,
    },
    {
      source: '当前海面观感',
      field: 'anisotropy',
      label: '前向散射各向异性',
      min: -0.95,
      max: 0.95,
      step: 0.01,
      slider: true,
    },
    {
      source: '屏幕空间反射',
      field: 'maxDistance',
      label: '屏幕倒影追踪距离',
      unit: 'm',
      min: 0.1,
      max: 120,
      step: 0.5,
      slider: true,
      help: '由当前相机范围约束；关闭 SSR 的分支需要先切回支持分支。',
    },
    {
      source: '屏幕空间反射',
      field: 'thickness',
      label: '倒影厚度容差',
      unit: 'm',
      min: 0.01,
      max: 2,
      step: 0.01,
      slider: true,
    },
    {
      source: '屏幕空间反射',
      field: 'maxRoughness',
      label: '倒影保留的粗糙度上限',
      min: 0,
      max: 1,
      step: 0.01,
      slider: true,
    },
  ],
  waves: [
    {
      source: '风浪方向',
      field: 'windDirectionDegrees',
      label: '主风向',
      unit: '°',
      min: 0,
      max: 360,
      step: 1,
      slider: true,
      help: '改变确定性波谱传播方向。',
    },
    {
      source: '质量负载与探针数量',
      field: 'waveCount',
      label: '波数量',
      min: 1,
      max: 64,
      step: 1,
      slider: true,
      help: '重新生成确定性波谱，不只是重复相同波。',
    },
    {
      source: '局部水波与泡沫配方',
      field: 'oceanPatchConfig.windSpeedMPerSec',
      label: 'FFT 海谱风速',
      unit: 'm/s',
      min: 0.1,
      max: 30,
      step: 0.1,
      slider: true,
      help: '停止驱动后，自由波振幅消退到 5% 的时间；背景风浪持续驱动，独立于局部波。',
    },
    {
      source: '风浪方向',
      field: 'wavelengthScale',
      label: '波长尺度',
      unit: '×',
      min: 0.25,
      max: 3,
      step: 0.05,
      slider: true,
      help: '联动最短与最长波长；小值更密，大值更舒展，不改变波数量。',
    },
    {
      source: '风浪方向',
      field: 'directionSpreadDegrees',
      label: '风浪方向散布',
      unit: '°',
      min: 0,
      max: 180,
      step: 1,
      slider: true,
      help: '低值整齐传播，高值形成交错海浪。',
    },
    {
      source: '风浪方向',
      field: 'spectrumRandomness',
      label: '波谱随机程度',
      min: 0,
      max: 1,
      step: 0.05,
      slider: true,
      help: '保持相同种子，重新生成确定性波谱。',
    },
  ],
  foam: [
    {
      source: '局部水波与泡沫配方',
      field: 'oceanPatchConfig.phillipsAmplitude',
      label: '局部白沫触发坡度',
      min: 0,
      max: 0.25,
      step: 0.005,
      slider: true,
      help: '降低阈值使更多波面产生新覆盖率。',
    },
    {
      source: '局部水波与泡沫配方',
      field: 'oceanPatchConfig.chopHack',
      label: '局部白沫生成率',
      unit: '1/s',
      min: 0,
      max: 12,
      step: 0.1,
      slider: true,
    },
    {
      source: '局部水波与泡沫配方',
      field: 'oceanPatchConfig.timeScale',
      label: 'FFT 时间尺度',
      unit: '×',
      min: 0,
      max: 10,
      step: 0.1,
      slider: true,
      help: '停止生成后的指数衰减时间；0 表示永久保留。持续起沫的波仍会产生新覆盖率。',
    },
    {
      source: '接触泡沫历史',
      field: 'fadeToFivePercentSeconds',
      label: '接触尾迹消退到 5%',
      unit: 's',
      step: 0.01,
    },
    {
      source: '局部水波与泡沫配方',
      field: 'oceanPatchConfig.slosh',
      label: '航行扰动与船尾波增益',
      unit: '×',
      min: 0,
      max: 8,
      step: 0.1,
      slider: true,
      help: '原生运动输运源增益，独立于自由波衰减和落水源增益。',
    },
  ],
  hull: [
    {
      source: '质量负载与探针数量',
      field: 'pontoonCount',
      label: '浮力探针',
      unit: '个',
      min: 4,
      max: 32,
      step: 2,
      slider: true,
      help: '4–32 个，偶数；数量变化保持原有浮力容量。',
    },
    {
      source: '质量负载与探针数量',
      field: 'contactProbeCount',
      label: '船体接触探针',
      unit: '个',
      min: 4,
      max: 88,
      step: 1,
      slider: true,
      help: '用于接触与尾迹；独立于浮力探针。',
    },
    {
      source: '船体刚体：质量与原生阻尼',
      field: 'mass',
      label: '船体质量',
      unit: 'kg',
      min: 0.01,
      step: 0.25,
      help: '发布原生质量与配对惯性；等待下一原生步接纳。',
    },
    {
      source: '船体刚体：质量与原生阻尼',
      field: 'linearDamping',
      label: '原生线性阻尼',
      unit: '1/s',
      min: 0,
      max: 2,
      step: 0.01,
      slider: true,
    },
    {
      source: '船体刚体：质量与原生阻尼',
      field: 'angularDamping',
      label: '原生旋转阻尼',
      unit: '1/s',
      min: 0,
      max: 3,
      step: 0.01,
      slider: true,
    },
    {
      source: '船体探针尺度',
      field: 'pontoonRadiusM',
      label: '浮力探针平均半径',
      unit: 'm',
      min: 0.05,
      max: 5,
      step: 0.05,
      slider: true,
      help: '读回当前平均值，修改时将所有探针设为相同世界半径；改变实际排水体积。',
    },
    {
      source: '船体探针尺度',
      field: 'contactRadiusM',
      label: '接触探针平均半径',
      unit: 'm',
      min: 0.02,
      max: 5,
      step: 0.02,
      slider: true,
    },
    {
      source: '原生浮力与阻尼',
      field: 'buoyancyCoefficientNPerM3',
      label: '排水浮力强度',
      unit: 'N/m³',
      min: 0,
      step: 100,
      help: '实际浸没体积的受力系数；影响吃水和升沉，不替换原生质量。',
    },
    {
      source: '原生浮力与阻尼',
      field: 'maxBuoyantForceN',
      label: '单探针浮力上限',
      unit: 'N',
      min: 0,
      step: 100,
    },
    {
      source: '原生浮力与阻尼',
      field: 'dampingNPerMps',
      label: '升沉稳定阻尼',
      unit: 'N·s/m',
      min: 0,
      step: 100,
      help: '抵抗竖直运动，减少船体上下摆动。',
    },
    {
      source: '原生浮力与阻尼',
      field: 'dampingNPerMpsSquared',
      label: '高速升沉阻尼',
      unit: 'N·s²/m²',
      min: 0,
      step: 100,
    },
    { source: '原生浮力与阻尼', field: 'applyDrag', label: '启用原生水阻力' },
    {
      source: '原生浮力与阻尼',
      field: 'linearDragCoefficient',
      label: '低速水阻力',
      min: 0,
      step: 0.05,
    },
    {
      source: '原生浮力与阻尼',
      field: 'quadraticDragCoefficient',
      label: '高速水阻力',
      min: 0,
      step: 0.05,
    },
    {
      source: '原生浮力与阻尼',
      field: 'angularDragPerSecond',
      label: '水中转动阻力',
      unit: '1/s',
      min: 0,
      max: 5,
      step: 0.05,
      slider: true,
    },
  ],
  driving: [
    {
      source: '动力与舵效',
      field: 'thrustAccelerationMps2',
      label: '前进推力',
      unit: 'm/s²',
      min: 0,
      max: 6,
      step: 0.1,
      slider: true,
    },
    {
      source: '动力与舵效',
      field: 'reverseRatio',
      label: '倒车推力比例',
      min: 0,
      max: 1,
      step: 0.05,
      slider: true,
    },
    {
      source: '动力与舵效',
      field: 'boostMultiplier',
      label: 'Space 加速倍率',
      unit: '×',
      min: 1,
      max: 4,
      step: 0.1,
      slider: true,
    },
    {
      source: '动力与舵效',
      field: 'turnAccelerationRadps2',
      label: '舵转向强度',
      unit: 'rad/s²',
      min: 0,
      max: 1,
      step: 0.01,
      slider: true,
    },
    {
      source: '动力与舵效',
      field: 'throttleResponseSeconds',
      label: '油门响应',
      unit: 's',
      min: 0,
      max: 5,
      step: 0.1,
      slider: true,
    },
    {
      source: '动力与舵效',
      field: 'rudderResponseSeconds',
      label: '舵响应',
      unit: 's',
      min: 0,
      max: 3,
      step: 0.05,
      slider: true,
      help: '与原生旋转阻尼共同决定转向惯性。',
    },
    {
      source: '动力与舵效',
      field: 'rudderReferenceSpeedMps',
      label: '满舵效参考航速',
      unit: 'm/s',
      min: 0.1,
      max: 12,
      step: 0.1,
      slider: true,
    },
    {
      source: '动力与舵效',
      field: 'lateralResistancePerSecond',
      label: '侧滑抑制',
      unit: '1/s',
      min: 0,
      max: 4,
      step: 0.05,
      slider: true,
      help: '人工驾驶时抵抗横向漂移；原生波浪、惯性和水阻仍参与运动。',
    },
  ],
  entry: [
    {
      source: '发射器与炮弹（下次发射生效）',
      field: 'horizontalSpeedMps',
      label: '炮弹水平初速',
      unit: 'm/s',
      min: 0,
      max: 30,
      step: 0.5,
      slider: true,
    },
    {
      source: '发射器与炮弹（下次发射生效）',
      field: 'radiusM',
      label: '炮弹半径',
      unit: 'm',
      min: 0.05,
      max: 3,
      step: 0.05,
      slider: true,
    },
    {
      source: '发射器与炮弹（下次发射生效）',
      field: 'massKg',
      label: '炮弹质量',
      unit: 'kg',
      min: 0.01,
      step: 1,
    },
    {
      source: '单次落水喷溅',
      field: 'burstCount',
      label: '单次喷溅水滴',
      unit: '粒',
      min: 0,
      step: 1,
      help: '整数，不超过已接纳容量；下一次落水生效。',
    },
    {
      source: '单次落水喷溅',
      field: 'capacity',
      label: '喷溅粒子容量',
      unit: '粒',
      min: 1,
      step: 1,
      help: 'GPU 分配上限，必须容纳单次喷溅；修改经粒子发布 owner 接纳，下一次落水生效。',
    },
    {
      source: '落水水花：喷射 / 尺寸 / 生命周期',
      field: 'lifetime',
      label: '入水效果存活基准',
      unit: 's',
      min: 0.1,
      max: 6,
      step: 0.1,
      slider: true,
      help: '下一次入水生效；实际寿命至少覆盖原生球径和入水速度决定的水幕分离与回落时间。',
    },
    {
      source: '落水水花：喷射 / 尺寸 / 生命周期',
      field: 'dropletSize',
      label: '水滴尺寸基准',
      unit: 'm',
      min: 0.005,
      max: 0.3,
      step: 0.005,
      slider: true,
      help: '以 0.6 m 球半径校准，实际尺寸随原生球径缩放；细滴从水幕或水舌边缘连续分离。',
    },
    {
      source: '局部水波与泡沫配方',
      field: 'oceanPatchConfig.normalDomainSizeM',
      label: '落水扩散波增益',
      unit: '×',
      min: 0,
      max: 30,
      step: 0.5,
      slider: true,
    },
    {
      source: '发射器与炮弹（下次发射生效）',
      field: 'upwardSpeedMps',
      label: '炮弹上抛初速',
      unit: 'm/s',
      min: 0,
      max: 15,
      step: 0.5,
      slider: true,
    },
    {
      source: '发射器与炮弹（下次发射生效）',
      field: 'playerTimeScale',
      label: '水滴播放时间倍率',
      unit: '×',
      min: 0.1,
      max: 3,
      step: 0.1,
      slider: true,
      help: '下一次发射生效，仅改变粒子时钟；不改变原生炮弹与波场时间。',
    },
    {
      source: '入水响应强度',
      field: 'crownResponseRatio',
      label: '水冠入水响应',
      unit: '×',
      min: 0.01,
      max: 1.25,
      step: 0.01,
      slider: true,
      help: '调整原生入水速度和球半径决定的水冠与后续水舌响应；1 为标准响应，不直接指定喷射速度或高度。',
    },
    {
      source: '落水水花：喷射 / 尺寸 / 生命周期',
      field: 'radialSpeed',
      label: '水幕扩展响应基准',
      unit: 'm/s',
      min: 0.1,
      max: 2.25,
      step: 0.1,
      slider: true,
      help: '1.8 为标准响应；原生球径与入水速度决定实际扩展速度，最高采用 1.25 倍响应。水滴继承分离边缘的切向速度。',
    },
    {
      source: '落水水花：喷射 / 尺寸 / 生命周期',
      field: 'opacity',
      label: '水滴可见浓度',
      min: 0.01,
      max: 1,
      step: 0.01,
      slider: true,
      help: '入水可见度基准，随原生入水响应缩放；水滴在边缘分离阶段逐渐显现，并受深度软化与寿命渐隐影响。',
    },
  ],
  weather: [
    {
      source: '天空光照表现',
      field: 'sunTint',
      label: '直射日光色调',
      inputType: 'color',
      help: '线性 RGB 光色；天气切换会采用对应天气的日光配色。',
    },
    {
      source: '天空光照表现',
      field: 'sunIntensity',
      label: '日光强度',
      unit: 'lux',
      min: 0,
      max: 20,
      step: 0.1,
      slider: true,
    },
    {
      source: '天空光照表现',
      field: 'ambientIntensity',
      label: '环境补光',
      unit: '×',
      min: 0,
      max: 4,
      step: 0.05,
      slider: true,
      help: '天空图像的环境照明倍率，独立于曝光。',
    },
    {
      source: '天空光照表现',
      field: 'sunAzimuth',
      label: '照明日光方位',
      unit: '°',
      min: -180,
      max: 180,
      step: 1,
      slider: true,
      help: '改变实际直射光方向；预制天空图中的太阳位置保持不变。',
    },
    {
      source: '天空光照表现',
      field: 'sunElevation',
      label: '照明日光高度',
      unit: '°',
      min: 1,
      max: 89,
      step: 1,
      slider: true,
      help: '改变直射光和阴影角度，不重建天空图。',
    },
  ],
  view: [
    {
      source: '镜头取景',
      field: 'fovDegrees',
      label: '镜头视野',
      unit: '°',
      min: 20,
      max: 100,
      step: 1,
      slider: true,
      help: '较低值压缩透视，较高值容纳更多场景；直接写入摄影机视场角。',
    },
    {
      source: '摄影机与光学',
      field: 'near',
      label: '近裁剪距离',
      unit: 'm',
      min: 0.01,
      max: 2,
      step: 0.01,
    },
    {
      source: '摄影机与光学',
      field: 'far',
      label: '远裁剪距离',
      unit: 'm',
      min: 50,
      max: 4000,
      step: 10,
    },
  ],
};

/** Presentation projections retain the exact setters/readbacks of their existing owner forms. */
export function mountCoastControls(
  sources: readonly Form[],
  forms: Form[],
  advanced: HTMLElement,
  qualityLabel: HTMLElement,
  manualLabel: HTMLElement,
  drivingHelp: HTMLElement,
) {
  document.getElementById('quality-controls')?.append(qualityLabel);
  document.getElementById('driving-controls')?.prepend(manualLabel, drivingHelp);
  advanced.className = 'coast-advanced-forms';
  for (const [dimension, definitions] of Object.entries(controls)) {
    const parent = document.getElementById(`controls-${dimension}`);
    if (!parent) throw new Error(`Missing coast control dimension ${dimension}`);
    const initial = definitions.flatMap((definition) => {
      const source = sources.find((form) => form.title === definition.source);
      const field = source?.fields.find((field) => field.name === definition.field);
      if (!source || !field)
        throw new Error(`Missing scene control owner: ${definition.source}.${definition.field}`);
      return [{ definition, source, field }];
    });
    const decorate = (field: RuntimeFormField, definition: Control): RuntimeFormField => {
      const seconds = (rate: unknown) => (Number(rate) === 0 ? 0 : -Math.log(0.05) / Number(rate));
      const value = definition.decaySeconds ? seconds(field.value) : field.value;
      return {
        ...field,
        ...definition,
        help: [definition.help, field.help].filter(Boolean).join(' '),
        value,
        ...(definition.decaySeconds
          ? {
              read: () => seconds(field.read?.()),
              set: (value: unknown) => {
                const time = Number(value);
                if (!Number.isFinite(time) || time < 0) throw new Error('消退时间必须为非负秒数');
                if (time === 0 && field.name.includes('waveDamping'))
                  throw new Error('Free wave damping requires a positive decay rate');
                field.set(time === 0 ? 0 : -Math.log(0.05) / time);
              },
            }
          : {}),
        defaultValue: value,
      };
    };
    const fields: RuntimeFormFields = Object.assign(
      initial.map(({ field, definition }) => decorate(field, definition)),
      {
        readFields: () => {
          const observations = new Map<Form, readonly RuntimeFormField[]>();
          return initial.flatMap<RuntimeFormField>(({ source, field, definition }) => {
            let observation = observations.get(source);
            if (!observation) {
              observation = readRuntimeFormFields(source.fields);
              observations.set(source, observation);
            }
            const current = observation.find((entry) => entry.name === field.name);
            return current
              ? [
                  {
                    ...decorate(current, definition),
                    defaultValue: decorate(field, definition).value,
                  },
                ]
              : [
                  {
                    ...decorate(field, definition),
                    readonly: true,
                    help: '当前配置没有此参数分支；恢复支持的配方后可调。',
                  },
                ];
          });
        },
      },
    );
    const form = runtimeForm(parent, '常用调控', fields);
    form.section.className = 'coast-primary-fields';
    form.section.open = true;
    forms.push(form);
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>('.dimension-nav a')) {
    link.addEventListener('click', (event) => {
      const target = document.getElementById(link.hash.slice(1));
      if (!(target instanceof HTMLDetailsElement)) return;
      event.preventDefault();
      target.open = true;
      target.scrollIntoView({ block: 'start' });
    });
  }
}
