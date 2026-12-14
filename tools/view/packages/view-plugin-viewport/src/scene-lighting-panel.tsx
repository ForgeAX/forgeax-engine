import type {
  ScenePreviewLightingState,
  ScenePreviewLightingUpdate,
  ScenePreviewLightingVector,
} from '@forgeax/engine/app/workspace';
import { Button, CollapsibleSection, ColorPicker, Field, FloatingMenu, RangeInput, Select, Switch, Text, TextInput } from '@forgeax/view-components';
import type { WorkspaceState } from '@forgeax/view-workspace-core/contract';
import { getViewLocale } from '@forgeax/view-workspace-core/locale-bridge';
import { useId, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { t } from './i18n/index.ts';
import './scene-lighting-panel.css';

type SettingsProps = {
  lighting: ScenePreviewLightingState;
  draft: ScenePreviewLightingUpdate | undefined;
  assets: WorkspaceState['assets'];
  error: string;
  update: (changes: ScenePreviewLightingUpdate) => void;
};

function NumberInput({ label, value, minimum, maximum, unit, onCommit }: {
  label: string;
  value: number;
  minimum?: number;
  maximum?: number;
  unit?: string;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string>();
  return <div className="fx-scene-lighting__number" data-unit={unit}>
    <TextInput type="number" step="any" min={minimum} max={maximum} aria-label={label}
    value={draft ?? value}
    onChange={event => setDraft(event.currentTarget.value)}
    onBlur={event => {
      const input = event.currentTarget;
      if (draft !== undefined && input.value && input.validity.valid) onCommit(input.valueAsNumber);
      setDraft(undefined);
    }}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
  />
    {unit && <span aria-hidden="true">{unit}</span>}
  </div>;
}

function IntensityControl({ label, value, onChange }: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  return <div className="fx-scene-lighting__adjust">
    <RangeInput aria-label={label} value={Math.min(4, value)} min={0} max={4} step={0.01}
      onChange={event => onChange(event.currentTarget.valueAsNumber)} />
    <NumberInput label={label} value={value} minimum={0} unit="×" onCommit={onChange} />
  </div>;
}

const displayDegrees = (degrees: number) => Number(degrees.toFixed(2));

function VectorInput({ label, axes, value, onCommit }: {
  label: string;
  axes: readonly [string, string, string];
  value: ScenePreviewLightingVector;
  onCommit: (value: ScenePreviewLightingVector) => void;
}) {
  return <Field label={label}>
    <div className="fx-scene-lighting__channels">
      {axes.map((axis, index) => <Field key={axis} label={axis}>
        <NumberInput label={`${label} ${axis}`} value={value[index]!} minimum={0}
          onCommit={number => {
            const next: [number, number, number] = [...value];
            next[index] = number;
            onCommit(next);
          }} />
      </Field>)}
    </div>
  </Field>;
}

function LightingPanel({ lighting, draft, assets, error, update }: SettingsProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect>();
  const [advanced, setAdvanced] = useState(false);
  const environmentId = useId();
  const enabled = draft?.enabled ?? lighting.enabled;
  const settings = { ...lighting.settings, ...draft };
  const title = t('viewport.lighting');
  const environmentLabel = t('viewport.lightingEnvironmentGroup');
  const keyLabel = t('viewport.lightingKeyGroup');
  const rgb = [t('viewport.lightingR'), t('viewport.lightingG'), t('viewport.lightingB')] as const;
  const colorLabel = t('viewport.lightingColor');
  const intensityLabel = t('viewport.lightingIntensity');
  const yawLabel = t('viewport.lightingYaw');
  const elevationLabel = t('viewport.lightingElevation');
  const [pitch, yaw, roll] = settings.rotation;
  const changeColor = (value: ScenePreviewLightingVector) => update({ color: value });
  const close = () => { setAnchor(undefined); };
  return <>
    <Button size="compact" variant="secondary" ref={trigger}
      aria-haspopup="dialog" aria-expanded={!!anchor}
      data-testid="scene-preview-lighting"
      onClick={event => setAnchor(anchor ? undefined : event.currentTarget.getBoundingClientRect())}
    >{title}</Button>
    <FloatingMenu open={!!anchor} anchorRect={anchor ?? null} align="end"
      ignorePointerWithin={[trigger]} onClose={close}
      containerProps={{ role: 'dialog', 'aria-label': title }}>
      <div className="fx-menu fx-scene-lighting">
        <header className="fx-scene-lighting__header">
          <Text as="h2" variant="heading">{title}</Text>
          <Switch label={t('viewport.lightingEnabled')} checked={enabled}
            onCheckedChange={value => update({ enabled: value })} />
        </header>
        {enabled ? <>
        <div className="fx-scene-lighting__body">
          <section className="fx-scene-lighting__group" aria-label={environmentLabel}>
            <div className="fx-scene-lighting__group-header">
              <Text as="h3" variant="heading">{environmentLabel}</Text>
              <ColorPicker label={`${environmentLabel} · ${colorLabel}`} locale={getViewLocale()}
                value={settings.color} onChange={([r, g, b]) => changeColor([r, g, b])} />
            </div>
            <Field label={t('viewport.lightingEnvironment')} htmlFor={environmentId} className="fx-scene-lighting__row">
              <Select id={environmentId} value={settings.environment ?? ''}
                onChange={event => update({ environment: event.currentTarget.value || null })}>
                <option value="builtin">{t('viewport.lightingBuiltin')}</option>
                <option value="">{t('viewport.lightingSolid')}</option>
                {assets?.filter(asset => asset.kind === 'equirect' && asset.guid !== lighting.builtInEnvironmentGuid).map(asset =>
                  <option key={asset.guid} value={asset.guid}>{asset.name ?? asset.label ?? asset.path ?? asset.guid}</option>
                )}
              </Select>
            </Field>
            <Field label={intensityLabel} className="fx-scene-lighting__row">
              <IntensityControl label={`${environmentLabel} · ${intensityLabel}`} value={settings.intensity}
                onChange={intensity => update({ intensity })} />
            </Field>
          </section>
          <section className="fx-scene-lighting__group" aria-label={keyLabel}>
            <div className="fx-scene-lighting__group-header">
              <Text as="h3" variant="heading">{keyLabel}</Text>
              <ColorPicker label={`${keyLabel} · ${colorLabel}`} locale={getViewLocale()} value={settings.keyColor}
                onChange={([r, g, b]) => update({ keyColor: [r, g, b] })} />
            </div>
            <Field label={intensityLabel} className="fx-scene-lighting__row">
              <IntensityControl label={`${keyLabel} · ${intensityLabel}`} value={settings.keyIntensity}
                onChange={keyIntensity => update({ keyIntensity })} />
            </Field>
            <Field label={t('viewport.lightingDirection')} className="fx-scene-lighting__row">
              <div className="fx-scene-lighting__bearing">
                <Field label={yawLabel}>
                  <NumberInput label={`${keyLabel} · ${yawLabel}`} value={displayDegrees(settings.keyAzimuth)} unit="°"
                    onCommit={keyAzimuth => update({ keyAzimuth })} />
                </Field>
                <Field label={elevationLabel}>
                  <NumberInput label={`${keyLabel} · ${elevationLabel}`} value={displayDegrees(settings.keyElevation)}
                    minimum={-90} maximum={90} unit="°" onCommit={keyElevation => update({ keyElevation })} />
                </Field>
              </div>
            </Field>
          </section>
          <CollapsibleSection title={t('viewport.lightingAdvanced')} open={advanced} onOpenChange={setAdvanced}>
            <div className="fx-scene-lighting__advanced">
              {settings.environment !== null &&
                <div className="fx-scene-lighting__angles">
                  <Field label={yawLabel}>
                    <NumberInput label={`${environmentLabel} · ${yawLabel}`} value={yaw} unit="°"
                      onCommit={value => update({ rotation: [pitch, value, roll] })} />
                  </Field>
                  <Field label={t('viewport.lightingPitch')}>
                    <NumberInput label={t('viewport.lightingPitch')} value={pitch} unit="°"
                      onCommit={value => update({ rotation: [value, yaw, roll] })} />
                  </Field>
                  <Field label={t('viewport.lightingRoll')}>
                    <NumberInput label={t('viewport.lightingRoll')} value={roll} unit="°"
                      onCommit={value => update({ rotation: [pitch, yaw, value] })} />
                  </Field>
                </div>}
              <VectorInput label={t('viewport.lightingColorRGB')} axes={rgb} value={settings.color} onCommit={changeColor} />
              <VectorInput label={t('viewport.lightingKeyColorRGB')} axes={rgb} value={settings.keyColor}
                onCommit={keyColor => update({ keyColor })} />
              <VectorInput label={t('viewport.lightingGround')} axes={rgb} value={settings.groundColor}
                onCommit={value => update({ groundColor: value })} />
              <VectorInput label={t('viewport.lightingDiffuse')} axes={rgb} value={settings.ambientIrradiance}
                onCommit={value => update({ ambientIrradiance: value })} />
            </div>
          </CollapsibleSection>
        </div>
        <footer className="fx-scene-lighting__footer">
          <Text variant="caption">{t('viewport.lightingScope')}</Text>
          <Button size="compact" variant="quiet" onClick={() => update({ reset: true })}>{t('viewport.lightingReset')}</Button>
        </footer>
        </> : <Text as="p" variant="caption" className="fx-scene-lighting__off">{t('viewport.lightingOff')}</Text>}
        {(error || lighting.error) && <div role="alert" className="fx-scene-lighting__error">{error || lighting.error}</div>}
      </div>
    </FloatingMenu>
  </>;
}

export function mountLightingPanel(element: HTMLElement) {
  const root = createRoot(element);
  return {
    render({ key, lighting, draft, assets, error, update }: {
      key: string;
      lighting: ScenePreviewLightingState | undefined;
      draft: SettingsProps['draft'];
      assets: WorkspaceState['assets'];
      error: string;
      update: SettingsProps['update'];
    }) {
      root.render(lighting ? <LightingPanel key={key} lighting={lighting} draft={draft} assets={assets} error={error} update={update} /> : null);
    },
    dispose() { root.unmount(); },
  };
}
