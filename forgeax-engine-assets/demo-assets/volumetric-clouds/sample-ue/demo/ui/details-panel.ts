import {
  detailById,
  detailFields,
  displayValue,
  fieldId,
  inactiveReason,
  inheritQuality,
  toEngineValue,
  type DetailField,
  type DetailState,
  type Domain,
} from '../details.ts';

type View = NonNullable<DetailState['view']>;
type Post = (message: Record<string, unknown>) => void;

function short(value: number) {
  if (Number.isInteger(value)) return String(value);
  const display = String(Number(value.toPrecision(7)));
  return display.length > 11 ? value.toExponential(5) : display;
}

function format(field: DetailField, value: unknown): string {
  if (value === undefined) return '—';
  if (field.inheritQuality && value === inheritQuality) return '自动继承画质组';
  if (Array.isArray(value)) return value.map(short).join(' / ');
  const option = field.choices?.find(([key]) => key === value);
  if (option) return option[1];
  if (typeof value === 'number') return short(value);
  if (typeof value === 'boolean') return value ? '开' : '关';
  return String(value);
}

// The submitted view can differ from the ECS settings (atmosphere radius, VRT, time).
function submitted(field: DetailField, view: View) {
  if (field.domain === 'material') return view.materialValues[field.key];
  if (field.domain === 'layer') {
    if (field.key === 'material') {
      const name =
        view.instanceGuid ??
        (view.instanceHandle === undefined
          ? `母材质 ${view.materialGuid}`
          : `实时实例 #${view.instanceHandle} · 修订 ${view.instanceRevision}`);
      const texture = view.materialValues.Noise_Texture3D;
      const noise = detailById.get('material.Noise_Texture3D');
      return typeof texture === 'string' && noise ? `${name} / ${format(noise, texture)}` : name;
    }
    return displayValue(field, view.layer[field.key]);
  }
  switch (field.key) {
    case 'mode':
      return view.mode;
    case 'upsamplingMode':
      return view.upsamplingMode;
    default:
      return displayValue(field, view.rendering[field.key]);
  }
}

export function createDetails(overlay: HTMLElement, post: Post) {
  const part = <T extends HTMLElement = HTMLElement>(key: string) => {
    const element = overlay.querySelector<T>(`[data-ui-part="${key}"]`);
    if (!element) throw Error(`Missing details panel element ${key}`);
    return element;
  };
  const doc = overlay.ownerDocument;
  const panel = part('details');
  const toggle = part<HTMLButtonElement>('detail-toggle');
  const tabs = part('detail-tabs');
  const shadow = overlay.getRootNode() as ShadowRoot;
  const search = part<HTMLInputElement>('detail-search');
  const inactive = part<HTMLInputElement>('show-inactive');
  const reset = part<HTMLButtonElement>('detail-reset');
  const scroll = part('detail-scroll');
  const status = part('detail-status');
  const error = part('detail-error');
  let state: DetailState | undefined;
  let validation = '';
  let domain: Domain = 'layer';

  function button(parent: HTMLElement, text: string, run: () => void) {
    const el = doc.createElement('button');
    el.type = 'button';
    el.textContent = text;
    el.onclick = () => {
      run();
      el.blur();
    };
    parent.append(el);
    return el;
  }

  function showError() {
    error.textContent = validation || state?.error || '';
    error.hidden = !error.textContent;
  }

  function clear(id?: string) {
    validation = '';
    post({ action: 'reset-detail', id });
  }

  function row(field: DetailField, group: HTMLDetailsElement) {
    const id = fieldId(field);
    const root = doc.createElement('div');
    root.className = 'detail-field';
    root.dataset.field = id;
    const heading = doc.createElement('div');
    heading.className = 'field-heading';
    const name = doc.createElement('span');
    name.textContent = field.name;
    const unit = doc.createElement('small');
    unit.textContent =
      field.unit ?? (field.kind === 'boolean' && domain === 'material' ? '静态开关' : '');
    const range =
      field.min !== undefined || field.max !== undefined
        ? `合法范围 ${field.min ?? '−∞'} … ${field.max ?? '+∞'}`
        : '';
    name.title = [
      field.description,
      id,
      `默认 ${format(field, displayValue(field, field.value))}`,
      range,
      field.slider && `滑杆 ${field.slider.join(' … ')}`,
    ]
      .filter(Boolean)
      .join('\n');
    heading.append(name, unit);
    const undo = button(heading, '重置', () => clear(id));
    undo.title = `清除 ${field.name} 的覆盖，跟随当前场景`;
    undo.setAttribute('aria-label', undo.title);
    const controls = doc.createElement('div');
    controls.className = 'field-controls';
    const result = doc.createElement('output');
    root.append(heading, controls, result);
    group.append(root);

    const inputs: (HTMLInputElement | HTMLSelectElement)[] = [];
    // Store the untouched channels at full precision, independent of the compact input text.
    let vectorValues: number[] = [];
    function edit(value: unknown) {
      try {
        toEngineValue(field, value); // Validate in editor units. Conversion belongs to game.ts.
        validation = '';
        if (Array.isArray(value)) vectorValues = value;
        post({ action: 'edit-detail', id, value });
      } catch (e) {
        validation = String(e) + (range ? ` · ${range}` : '');
        sync(true);
      }
      showError();
    }

    if (field.kind === 'select') {
      const select = doc.createElement('select');
      const choices = field.choices;
      if (!choices?.length) throw Error(`Missing options for ${id}`);
      for (const [key, label] of choices) {
        const option = doc.createElement('option');
        option.value = String(key);
        option.textContent = label;
        select.append(option);
      }
      select.onchange = () => {
        edit(choices[select.selectedIndex]?.[0]);
        select.blur();
      };
      inputs.push(select);
      controls.append(select);
    } else if (field.kind === 'boolean') {
      const box = doc.createElement('input');
      box.type = 'checkbox';
      box.onchange = () => {
        edit(box.checked);
        box.blur();
      };
      inputs.push(box);
      controls.append(box);
    } else {
      const vector = Array.isArray(field.value);
      const count = Array.isArray(field.value) ? field.value.length : 1;
      for (let i = 0; i < count; i++) {
        const number = doc.createElement('input');
        number.type = 'number';
        number.step = field.integer ? '1' : 'any';
        if (field.min !== undefined) number.min = String(field.min);
        if (field.max !== undefined) number.max = String(field.max);
        number.onchange = () => {
          if (vector) {
            const values = [...vectorValues];
            values[i] = number.valueAsNumber;
            edit(values);
          } else edit(number.valueAsNumber);
        };
        number.onkeydown = (e) => {
          if (e.key === 'Enter') number.blur();
          if (e.key === 'Escape') sync(true);
        };
        if (vector) {
          const channel = field.channels?.[i] ?? ['R', 'G', 'B', 'A'][i];
          const label = doc.createElement('label');
          label.textContent = channel;
          label.append(number);
          controls.append(label);
          number.setAttribute('aria-label', `${field.name} ${channel}`);
          number.readOnly = channel === 'N / A';
        } else {
          controls.append(number);
        }
        inputs.push(number);
      }
      if (field.slider) {
        const slider = doc.createElement('input');
        slider.type = 'range';
        slider.min = String(field.slider[0]);
        slider.max = String(field.slider[1]);
        slider.step = field.integer ? '1' : 'any';
        slider.title = `滑杆 ${field.slider.join(' … ')}`;
        slider.oninput = () => {
          inputs[0].value = short(slider.valueAsNumber);
          edit(Number(slider.value));
        };
        slider.onchange = () => slider.blur();
        slider.setAttribute('aria-label', `${field.name} 滑杆`);
        inputs.push(slider);
        controls.append(slider);
      }
    }
    const inherit = field.inheritQuality
      ? button(controls, '跟随画质', () => edit(inheritQuality))
      : undefined;
    if (inherit) inherit.title = '使用当前画质组的采样距离，输入数字可切回手动';
    inputs[0].setAttribute('aria-label', inputs[0].getAttribute('aria-label') ?? field.name);
    const keywords = [
      id,
      field.name,
      field.group,
      field.unit,
      ...(field.channels ?? []),
      ...(field.choices ?? []).map(([, label]) => label),
    ]
      .join(' ')
      .toLowerCase();

    function sync(force = false) {
      if (!state) return;
      const value = state.inputs[id];
      const reason = inactiveReason(field, state);
      const enabled = reason === undefined;
      const changed = state.modified.includes(id);
      undo.hidden = !changed;
      root.classList.toggle('modified', changed);
      root.classList.toggle('inactive', !enabled);
      const query = search.value.trim().toLowerCase();
      root.hidden = (!enabled && !inactive.checked) || !keywords.includes(query);
      const automatic = field.inheritQuality && value === inheritQuality;
      if (inherit) {
        inherit.disabled = !enabled || value === undefined || !!automatic;
        inherit.textContent = automatic ? '自动继承中' : '跟随画质';
      }
      if (Array.isArray(value)) vectorValues = value;
      inputs.forEach((input, i) => {
        input.disabled = !enabled || value === undefined || ('readOnly' in input && input.readOnly);
        if (!force && input === shadow.activeElement) return;
        const v = Array.isArray(value) ? value[i] : value;
        if (input.type === 'checkbox') (input as HTMLInputElement).checked = v === true;
        else if (input.type === 'number' && typeof v === 'number') {
          const text = automatic ? '' : short(v);
          (input as HTMLInputElement).placeholder = automatic ? '自动' : '';
          if (input.value !== text) input.value = text;
          input.title = automatic ? '自动继承当前画质组' : String(v);
        } else if (input.value !== String(v)) input.value = v === undefined ? '' : String(v);
      });
      const effective = state.view && submitted(field, state.view);
      const receipt = `提交  ${format(field, effective)}`;
      result.textContent = reason
        ? `未激活 · ${reason}${field.domain === 'rendering' && effective !== undefined && effective !== value ? ' · ' + receipt : ''}`
        : receipt;
      result.title = effective === undefined ? '' : String(effective);
    }
    return { root, sync };
  }

  const groups = new Map<string, { el: HTMLDetailsElement; rows: ReturnType<typeof row>[] }>();
  const empty = doc.createElement('p');
  empty.textContent = '没有匹配的参数';
  const labels = { layer: '组件', material: '母材质', rendering: '渲染管线' };
  for (const key of Object.keys(labels) as Domain[]) {
    const count = detailFields.filter((f) => f.domain === key).length;
    const tab = button(tabs, `${labels[key]} · ${count}`, () => {
      domain = key;
      search.value = '';
      build();
    });
    tab.dataset.domain = key;
    tab.setAttribute('role', 'tab');
  }

  function build() {
    for (const tab of tabs.querySelectorAll('button')) {
      tab.setAttribute('aria-selected', String(tab.dataset.domain === domain));
    }
    scroll.replaceChildren();
    groups.clear();
    for (const field of detailFields) {
      if (field.domain !== domain) continue;
      let group = groups.get(field.group);
      if (!group) {
        const el = doc.createElement('details');
        el.open = true;
        const summary = doc.createElement('summary');
        summary.textContent = field.group;
        el.append(summary);
        group = { el, rows: [] };
        groups.set(field.group, group);
        scroll.append(el);
      }
      group.rows.push(row(field, group.el));
    }
    scroll.append(empty);
    scroll.scrollTop = 0;
    refresh();
  }

  function refresh() {
    if (!state || panel.hidden) return;
    showError();
    const view = state.view;
    reset.disabled = state.modified.length === 0;
    reset.textContent = state.modified.length ? `重置全部 · ${state.modified.length}` : '重置全部';
    status.textContent = view
      ? '视图 ' +
        view.viewId +
        ' · 提交 #' +
        view.frame +
        ' · ' +
        view.path +
        (view.rasterReason ? ` (${view.rasterReason})` : '') +
        ' · 历史' +
        (view.historyUsed ? '复用' : '未复用') +
        '\n追踪 ' +
        view.traceSize.join('×') +
        ' · 重建 ' +
        (view.reconstructionSize?.join('×') ?? '—') +
        ' · 主/影采样上限 ' +
        view.sampleCountMax +
        '/' +
        view.shadowSampleCountMax
      : '当前没有云层提交记录';
    empty.hidden = false;
    for (const { el, rows } of groups.values()) {
      for (const r of rows) r.sync();
      el.hidden = rows.every((r) => r.root.hidden);
      if (!el.hidden) empty.hidden = true;
    }
  }

  function show(open: boolean) {
    panel.hidden = !open;
    overlay.classList.toggle('editing', open);
    toggle.textContent = open ? '收起参数  ‹' : '展开参数  ›';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.blur();
    if (open) {
      if (state && !groups.size) build();
      else refresh();
      post({ action: 'read-details' });
    }
  }

  toggle.setAttribute('aria-expanded', 'false');
  toggle.onclick = () => show(Boolean(panel.hidden));
  part('detail-close').onclick = () => show(false);
  reset.onclick = () => {
    clear();
    reset.blur();
  };
  search.oninput = () => {
    for (const { el } of groups.values()) el.open = true;
    refresh();
  };
  inactive.onchange = () => {
    refresh();
    inactive.blur();
  };
  panel.onkeydown = (e) => {
    if (e.key === 'Escape') (e.target as HTMLElement).blur();
  };
  return (next: DetailState) => {
    state = next;
    if (!panel.hidden && !groups.size) build();
    else refresh();
  };
}
