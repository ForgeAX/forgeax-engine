import { ueCloudRefs } from '@forgeax-assets/ue-volumetric-clouds/references';
import type { VcUeControlApi } from '@forgeax-assets/ue-volumetric-clouds/demo/engine';
import { linearChannelToSrgb, srgbChannelToLinear } from '@forgeax/engine/types';
import { componentRows, materialRows, flatTextures, volumeTextures } from './fields.ts';

type Details = ReturnType<VcUeControlApi['details']>;
type Send = (value: Record<string, unknown>) => void;
type Field = {
  id: string;
  group: string;
  ue: string;
  label: string;
  description?: string;
  unit?: string;
  channels?: readonly string[];
  enabledBy?: string;
  choices?: ReadonlyArray<readonly [string | number, string]>;
};
const fields: Field[] = [
  ...componentRows.map(([key, ue, label, group]) => ({
    id: 'layer.' + key,
    ue,
    group,
    label,
    unit: key.endsWith('Meters') ? 'km' : undefined,
    choices:
      key === 'traceLimitMode'
        ? ([
            [0, '从云层入口'],
            [1, '从相机位置'],
          ] as const)
        : key === 'material'
          ? ([
              ['preset', '跟随档位'],
              ['balanced', '基准实例 · BGRA8'],
              ['compressed', '优化实例 · BC3'],
              ['master', '母材质默认值'],
            ] as const)
          : undefined,
  })),
  ...materialRows.map(({ key, label, group, meta }) => ({
    id: 'material.' + key,
    ue: key,
    group,
    label,
    description: meta.description,
    enabledBy: meta.enabledBy,
    unit: meta.kind === 'scalar' && meta.unit !== 'unitless' ? meta.unit : undefined,
    channels: meta.kind === 'vector' ? meta.channels : undefined,
    choices:
      meta.kind === 'texture'
        ? meta.dimension === '3d'
          ? volumeTextures
          : flatTextures
        : undefined,
  })),
];
const short = (v: number) => String(Number(v.toPrecision(7)));
function swatch(values: readonly number[]) {
  const scale = Math.max(1, ...values.slice(0, 3));
  return (
    '#' +
    values
      .slice(0, 3)
      .map((x) =>
        Math.round(255 * linearChannelToSrgb(Math.max(0, x) / scale))
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}
export function createEditor(root: ShadowRoot, send: Send, thumbs: Record<string, string>) {
  const doc = root.ownerDocument;
  const part = <T extends HTMLElement = HTMLElement>(key: string) =>
    root.querySelector<T>('[data-ui-part="' + key + '"]')!;
  const input = (kind: string, label: string) => {
    const e = doc.createElement('input');
    e.type = kind;
    e.setAttribute('aria-label', label);
    if (kind === 'number') e.step = 'any';
    return e;
  };
  const search = part<HTMLInputElement>('detail-search'),
    inactive = part<HTMLInputElement>('show-inactive');
  let tab = 'cloud-component';
  let latest: Details;
  const rows = new Map<string, { el: HTMLElement; update: () => void }>();
  function create(f: Field) {
    const { id, ue, label } = f;
    const material = id.startsWith('material.');
    const el = doc.createElement('div');
    el.className = 'property-row';
    el.dataset.field = id;
    const left = doc.createElement('span'),
      cell = doc.createElement('div');
    cell.className = 'value';
    el.append(left, cell);
    const initial = latest.inputs[id];
    const title = material ? ue : label;
    left.title = [ue, label, f.description].filter(Boolean).join(' · ');
    const reset = doc.createElement('button');
    reset.type = 'button';
    reset.className = 'reset';
    reset.textContent = '↶';
    reset.title = '恢复 ' + title;
    const clear = () => send({ action: 'reset-detail', id });
    reset.onclick = clear;
    const edit = (value: unknown) => send({ action: 'edit-detail', id, value });
    const override = material ? input('checkbox', '覆盖 ' + ue) : undefined;
    if (override) {
      override.className = 'override';
      override.onchange = () => (override.checked ? edit(latest.inputs[id]) : clear());
      left.append(override);
    }
    const text = doc.createElement('span');
    text.textContent = title;
    const controls: Array<HTMLInputElement | HTMLSelectElement> = [];
    const updates: (() => void)[] = [];
    const vector = Array.isArray(initial);
    if (vector) {
      el.classList.add('property-row-vector');
      const fold = doc.createElement('button');
      fold.type = 'button';
      fold.className = 'vector-toggle';
      fold.append(text);
      left.append(fold);
      const channels = doc.createElement('div');
      channels.className = 'vector-inputs';
      channels.hidden = true;
      const expand = () => {
        channels.hidden = !channels.hidden;
        fold.setAttribute('aria-expanded', String(!channels.hidden));
      };
      fold.setAttribute('aria-expanded', 'false');
      fold.onclick = expand;
      const preview = doc.createElement('button');
      preview.className = 'vector-preview';
      preview.type = 'button';
      preview.onclick = expand;
      cell.append(preview);
      const read = () => latest.inputs[id] as readonly number[];
      const color = ue.endsWith('Color') || ue === 'GroundAlbedo';
      if (color) {
        const picker = input('color', title + ' RGB');
        cell.prepend(picker);
        controls.push(picker);
        picker.onchange = () => {
          const rgb = read();
          const scale = Math.max(1, ...rgb.slice(0, 3));
          edit([
            ...[1, 3, 5].map(
              (i) => srgbChannelToLinear(parseInt(picker.value.slice(i, i + 2), 16) / 255) * scale,
            ),
            ...rgb.slice(3),
          ]);
        };
        updates.push(() => {
          picker.value = swatch(read());
        });
      }
      updates.push(() => {
        preview.textContent = read()
          .map((v) => Number(v.toPrecision(4)))
          .join(' / ');
        preview.title = read().map(short).join(' / ');
      });
      initial.forEach((_, i) => {
        const ch = f.channels?.[i] ?? 'RGBA'[i];
        const line = doc.createElement('label');
        line.className = 'vec-cell';
        const name = doc.createElement('span');
        name.className = 'vec-tag';
        name.textContent = ch;
        const n = input('number', ue + ' ' + ch);
        n.readOnly = ch === 'N / A';
        n.onchange = () => {
          const values = [...read()];
          if (Number.isFinite(n.valueAsNumber)) {
            values[i] = n.valueAsNumber;
            edit(values);
          }
          n.blur();
        };
        updates.push(() => {
          if (root.activeElement !== n) n.value = short(read()[i]);
        });
        controls.push(n);
        line.append(name, n);
        channels.append(line);
      });
      el.append(channels);
    } else {
      left.append(text);
      const choices = f.choices;
      if (choices) {
        const sel = doc.createElement('select');
        sel.setAttribute('aria-label', ue);
        for (const [value, name] of choices) {
          const option = doc.createElement('option');
          option.value = String(value);
          option.textContent = name;
          sel.append(option);
        }
        sel.onchange = () => {
          edit(choices[sel.selectedIndex][0]);
          sel.blur();
        };
        controls.push(sel);
        updates.push(() => {
          sel.value = String(latest.inputs[id]);
        });
        if (typeof initial === 'string') {
          const container = doc.createElement('div');
          container.className = 'asset-value';
          const tile = doc.createElement('canvas');
          tile.width = tile.height = 48;
          tile.className = 'asset-thumb' + (material ? '' : ' material-thumb');
          const description = doc.createElement('small');
          description.className = 'asset-info';
          container.append(tile, sel, description);
          cell.append(container);
          let drawn = '';
          updates.push(() => {
            const tex = material ? latest.inputs[id] : latest.inputs['material.Noise_Texture3D'];
            const guid = String(tex);
            if (guid === drawn) return;
            drawn = guid;
            const source =
              guid === ueCloudRefs.noiseCompressed.$asset || guid === ueCloudRefs.noiseSource.$asset
                ? ueCloudRefs.noise.$asset
                : guid;
            const ctx = tile.getContext('2d')!;
            ctx.clearRect(0, 0, 48, 48);
            if (thumbs[source]) {
              const pixels = atob(thumbs[source]);
              const img = ctx.createImageData(48, 48);
              for (let i = 0; i < 48 * 48; i++) {
                for (let ch = 0; ch < 3; ch++) img.data[4 * i + ch] = pixels.charCodeAt(3 * i + ch);
                img.data[4 * i + 3] = 255;
              }
              ctx.putImageData(img, 0, 0);
            }
            tile.title = material ? '源纹理预览 · ' + guid : '材质噪声源 · ' + guid;
            description.textContent = material
              ? ue === 'Noise_Texture3D'
                ? '体纹理 · 源切片'
                : '二维纹理'
              : 'm_SimpleVolumetricCloud';
            description.title = material ? guid : ueCloudRefs.material.$asset;
          });
        } else cell.append(sel);
      } else if (typeof initial === 'boolean') {
        const toggle = input('checkbox', ue);
        toggle.onchange = () => edit(toggle.checked);
        cell.append(toggle);
        controls.push(toggle);
        updates.push(() => {
          toggle.checked = Boolean(latest.inputs[id]);
        });
      } else {
        const n = input('number', ue);
        n.onchange = () => {
          if (Number.isFinite(n.valueAsNumber)) edit(n.valueAsNumber);
          n.blur();
        };
        cell.append(n);
        controls.push(n);
        updates.push(() => {
          if (root.activeElement !== n) n.value = short(Number(latest.inputs[id]));
        });
        if (f.unit) {
          const unit = doc.createElement('span');
          unit.className = 'unit';
          unit.textContent = f.unit;
          cell.append(unit);
        }
      }
    }
    cell.append(reset);
    part('group-' + f.group).append(el);
    rows.set(id, {
      el,
      update: () => {
        const off = Boolean(f.enabledBy && !latest.inputs['material.' + f.enabledBy]);
        const pinned = latest.modified.includes(id);
        if (override) {
          override.checked = pinned;
          override.disabled = off && !pinned;
        }
        reset.disabled = !pinned;
        el.classList.toggle('field-inactive', off);
        for (const e of controls) e.disabled = off;
        for (const update of updates) update();
      },
    });
  }
  function filter() {
    const query = search.value.trim().toLowerCase();
    const panel = part('tab-panel-' + tab);
    let count = 0;
    for (const f of fields) {
      const row = rows.get(f.id)?.el;
      if (!row || !panel.contains(row)) continue;
      row.hidden =
        (!inactive.checked && row.classList.contains('field-inactive')) ||
        ![f.label, f.ue, f.group, ...(f.channels ?? [])].some((s) =>
          s.toLowerCase().includes(query),
        );
      if (!row.hidden) count++;
    }
    for (const d of panel.querySelectorAll('details')) {
      d.hidden = !d.querySelector('.property-row:not([hidden])');
      if (query && !d.hidden) d.open = true;
    }
    part('search-empty').hidden = count > 0;
  }
  function switchTab(next: string) {
    tab = next;
    for (const name of ['cloud-component', 'cloud-material']) {
      const chosen = tab === name;
      const b = part('tab-btn-' + name);
      b.setAttribute('aria-selected', String(chosen));
      b.setAttribute('aria-pressed', String(chosen));
      const panel = part('tab-panel-' + name);
      panel.hidden = !chosen;
      panel.inert = !chosen;
      panel.setAttribute('aria-hidden', String(!chosen));
    }
    part('inactive-option').hidden = tab !== 'cloud-material';
    search.value = '';
    filter();
  }
  search.oninput = filter;
  inactive.onchange = filter;
  return {
    switchTab,
    render(details: Details) {
      latest = details;
      if (!rows.size) for (const field of fields) create(field);
      for (const row of rows.values()) row.update();
      filter();
      const status = part('cloud-status');
      status.dataset.state = details.error ? 'invalid' : 'ready';
      const v = details.view;
      status.textContent =
        details.error ??
        (v
          ? '已提交 · ' +
            v.traceSize.join('×') +
            ' → ' +
            (v.reconstructionSize ?? v.sceneSize).join('×') +
            ' · 主光线 ' +
            v.sampleCountMax +
            ' / 阴影 ' +
            v.shadowSampleCountMax +
            ' · 覆盖 ' +
            details.modified.length +
            ' 项'
          : '云层已关闭');
    },
  };
}
