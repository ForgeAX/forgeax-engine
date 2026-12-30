import {
  Button,
  CollapsibleSection,
  ColorPicker,
  Field,
  FloatingMenu,
  RangeInput,
  Select,
  Switch,
  Text,
  TextInput,
  useClipboardAction,
} from '@forgeax/view-components';
import {
  ENV_OVERRIDE_CHANNEL,
  envDegreesToRadians,
  envFieldRange,
  envRadiansToDegrees,
  formatEnvOverrideDiffJson,
  isEnvColorField,
  isEnvOverrideSnapshot,
  isEnvRadianAngleField,
  postEnvOverrideRequest,
  type EnvFieldDescriptor,
  type EnvFieldValue,
  type EnvOverrideSnapshot,
} from '@forgeax/view-plugin-scene';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import { VIEW_WORKSPACE_TAB_ID, type WorkspaceState } from '@forgeax/view-workspace-core/contract';
import { createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { Check, Copy, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../i18n';

function EnvFieldEditor({
  entity,
  componentName,
  field,
  locale,
  label,
  onChange,
}: {
  entity: number;
  componentName: string;
  field: EnvFieldDescriptor;
  locale: string;
  label: string;
  onChange: (entity: number, component: string, fieldKey: string, value: EnvFieldValue) => void;
}) {
  const { t } = useTranslation();
  if (typeof field.value === 'boolean') {
    return (
      <Field label={label} className="fx-env-override__row">
        <Switch
          label={label}
          checked={field.value}
          onCheckedChange={(checked) => onChange(entity, componentName, field.key, checked)}
        />
      </Field>
    );
  }
  if (field.enumLabels && typeof field.value === 'number') {
    const entries = Object.entries(field.enumLabels);
    return (
      <Field label={label} className="fx-env-override__row">
        <Select
          aria-label={label}
          value={String(field.value)}
          onChange={(event) => onChange(entity, componentName, field.key, Number(event.currentTarget.value))}
        >
          {entries.map(([name, value]) => (
            <option key={name} value={String(value)}>{name}</option>
          ))}
        </Select>
      </Field>
    );
  }
  if (Array.isArray(field.value) && isEnvColorField(field) && field.value.length === 3) {
    const rgb: [number, number, number] = [field.value[0] ?? 0, field.value[1] ?? 0, field.value[2] ?? 0];
    return (
      <Field label={label} className="fx-env-override__row">
        <div className="fx-env-override__color">
          <ColorPicker
            label={label}
            locale={locale === 'zh' ? 'zh' : 'en'}
            value={rgb}
            onChange={([r, g, b]) => onChange(entity, componentName, field.key, [r, g, b])}
          />
          <Text variant="caption" tone="muted" className="fx-env-override__rgb">
            {rgb.map((v) => v.toFixed(2)).join(', ')}
          </Text>
        </div>
      </Field>
    );
  }
  if (Array.isArray(field.value)) {
    const vectorValue = field.value;
    const axes = vectorValue.length === 4 ? ['X', 'Y', 'Z', 'W'] : ['X', 'Y', 'Z'];
    return (
      <Field label={label} className="fx-env-override__row">
        <div className={`fx-env-override__vec${vectorValue.length === 4 ? ' is-vec4' : ''}`}>
          {vectorValue.map((part, index) => (
            <label key={axes[index]} className="fx-env-override__axis">
              <span>{axes[index]}</span>
              <TextInput
                type="number"
                step="any"
                aria-label={`${label} ${axes[index]}`}
                value={Number.isFinite(part) ? Number(part.toFixed(4)) : 0}
                onChange={(event) => {
                  const nextValue = event.currentTarget.valueAsNumber;
                  if (!Number.isFinite(nextValue)) return;
                  const next = [...vectorValue];
                  next[index] = nextValue;
                  onChange(entity, componentName, field.key, next);
                }}
              />
            </label>
          ))}
        </div>
      </Field>
    );
  }
  const range = envFieldRange(componentName, field.key);
  const isRadian = isEnvRadianAngleField(componentName, field.key);
  const displayValue = isRadian ? envRadiansToDegrees(field.value) : Number(field.value.toFixed(4));
  const commit = (raw: number) => {
    if (!Number.isFinite(raw)) return;
    onChange(entity, componentName, field.key, isRadian ? envDegreesToRadians(raw) : raw);
  };
  const unitSuffix = range.unit === 'deg' ? '°' : range.unit;
  return (
    <Field
      label={unitSuffix ? `${label} (${unitSuffix})` : label}
      className="fx-env-override__row"
      data-overridden={field.overridden ? 'true' : undefined}
    >
      <div className="fx-env-override__adjust">
        <RangeInput
          aria-label={label}
          min={range.min}
          max={Math.max(range.max, displayValue)}
          step={range.step}
          value={Math.max(range.min, Math.min(Math.max(range.max, displayValue), displayValue))}
          onChange={(event) => commit(event.currentTarget.valueAsNumber)}
        />
        <TextInput
          type="number"
          step="any"
          aria-label={label}
          title={field.overridden ? t('view.environment.modified') : undefined}
          value={displayValue}
          onChange={(event) => commit(event.currentTarget.valueAsNumber)}
        />
      </div>
    </Field>
  );
}

export function EnvironmentOverridePopover({
  client,
}: {
  client?: Parameters<typeof createWorkspaceStateReader>[0];
}) {
  const { t, i18n } = useTranslation();
  const writeClipboard = useClipboardAction();
  const reader = useMemo(() => createWorkspaceStateReader(client), [client]);
  useEffect(() => () => reader.dispose(), [reader]);
  const workspace = useSyncExternalStore(
    reader.subscribe,
    () => reader.getSnapshot() as WorkspaceState | null,
    () => reader.getSnapshot() as WorkspaceState | null,
  );
  const scene = workspace?.scenePreview;
  const active = (workspace?.projectStatus?.phase ?? workspace?.projectPhase) === 'running'
    && workspace?.targetBinding === 'scene'
    && workspace?.selectedTabId === VIEW_WORKSPACE_TAB_ID
    && !workspace?.workspaceTargetLost
    && scene?.asset?.kind === 'scene'
    && Boolean(scene?.target?.targetId);
  const targetId = active ? scene?.target?.targetId : undefined;
  const sceneGuid = active ? scene?.asset?.guid : undefined;

  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [snapshot, setSnapshot] = useState<EnvOverrideSnapshot | null>(null);
  const [copied, setCopied] = useState(false);
  const [toolbarHost, setToolbarHost] = useState<HTMLElement | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!active) {
      setToolbarHost(null);
      setAnchor(null);
      return undefined;
    }
    const findHost = () => {
      const toolbar = document.querySelector<HTMLElement>('.fx-toolbar--viewport');
      setToolbarHost((current) => (current === toolbar ? current : toolbar));
    };
    findHost();
    const observer = new MutationObserver(findHost);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [active]);

  useEffect(() => {
    if (!active || !sceneGuid) {
      setSnapshot(null);
      return undefined;
    }
    const onMessage = (event: MessageEvent) => {
      if (window.location.origin !== 'null' && event.origin !== window.location.origin) return;
      if (!isEnvOverrideSnapshot(event.data)) return;
      if (sceneGuid && event.data.sceneGuid !== sceneGuid) return;
      setSnapshot(event.data);
    };
    window.addEventListener('message', onMessage);
    postEnvOverrideRequest(document, { channel: ENV_OVERRIDE_CHANNEL, kind: 'snapshot', sceneGuid }, targetId);
    const retry = setTimeout(() => {
      postEnvOverrideRequest(document, { channel: ENV_OVERRIDE_CHANNEL, kind: 'snapshot', sceneGuid }, targetId);
    }, 600);
    return () => {
      window.removeEventListener('message', onMessage);
      clearTimeout(retry);
    };
  }, [active, sceneGuid, targetId]);

  useEffect(() => () => {
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
  }, []);

  const updateField = useCallback((entity: number, component: string, field: string, value: EnvFieldValue) => {
    if (!sceneGuid) return;
    postEnvOverrideRequest(
      document,
      { channel: ENV_OVERRIDE_CHANNEL, kind: 'patch', sceneGuid, entity, component, field, value },
      targetId,
    );
  }, [sceneGuid, targetId]);

  const resetAll = useCallback(() => {
    if (!sceneGuid) return;
    postEnvOverrideRequest(
      document,
      { channel: ENV_OVERRIDE_CHANNEL, kind: 'reset', sceneGuid },
      targetId,
    );
  }, [sceneGuid, targetId]);

  const copyDiff = useCallback(() => {
    const text = formatEnvOverrideDiffJson(snapshot);
    void Promise.resolve(writeClipboard(text)).then(() => {
      setCopied(true);
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => {
        copyTimer.current = null;
        setCopied(false);
      }, 2000);
    }).catch(() => {});
  }, [snapshot, writeClipboard]);

  if (!active || !snapshot || snapshot.entities.length === 0) return null;

  const overrideCount = snapshot.overrideCount;
  const control = (
    <div className="fx-env-override-anchor" data-testid="env-override-anchor">
      <Button
        ref={triggerRef}
        size="compact"
        variant={overrideCount > 0 ? 'primary' : 'secondary'}
        leadingIcon={<SlidersHorizontal size={13} />}
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        data-testid="scene-environment-override"
        onClick={(event) => {
          if (anchor) {
            setAnchor(null);
            return;
          }
          postEnvOverrideRequest(document, { channel: ENV_OVERRIDE_CHANNEL, kind: 'snapshot', sceneGuid }, targetId);
          setAnchor(event.currentTarget.getBoundingClientRect());
        }}
      >
        {t('view.environment.button')}
        {overrideCount > 0 ? <span className="fx-env-override__badge">{overrideCount}</span> : null}
      </Button>
      <FloatingMenu
        open={Boolean(anchor)}
        anchorRect={anchor}
        align="end"
        ignorePointerWithin={[triggerRef]}
        onClose={() => setAnchor(null)}
        containerProps={{ role: 'dialog', 'aria-label': t('view.environment.title') }}
      >
        <div className="fx-menu fx-env-override" data-testid="env-override-popover">
          <header className="fx-env-override__header">
            <div>
              <Text as="h2" variant="heading">{t('view.environment.title')}</Text>
              <Text as="p" variant="caption" tone="muted">{t('view.environment.transientNote')}</Text>
            </div>
            <div className="fx-env-override__actions">
              <Button
                size="compact"
                variant="quiet"
                data-testid="env-override-copy"
                leadingIcon={copied ? <Check size={12} /> : <Copy size={12} />}
                disabled={overrideCount === 0}
                onClick={copyDiff}
              >
                {t(copied ? 'view.environment.copied' : 'view.environment.copyDiff')}
              </Button>
              <Button
                size="compact"
                variant="quiet"
                data-testid="env-override-reset"
                leadingIcon={<RotateCcw size={12} />}
                disabled={overrideCount === 0}
                onClick={resetAll}
              >
                {t('view.environment.reset')}
              </Button>
            </div>
          </header>
          <div className="fx-env-override__body">
            {snapshot.entities.map((entry) => (
              <div key={entry.entity} className="fx-env-override__entity">
                {entry.components.map((component) => (
                  <CollapsibleSection
                    key={`${entry.entity}:${component.name}`}
                    title={`${entry.label} · ${component.name}`}
                    defaultOpen={entry.components.length === 1 || ['DirectionalLight', 'VolumetricCloudLayer', 'Fog'].includes(component.name)}
                  >
                    <div className="fx-env-override__fields">
                      {component.fields.map((field) => (
                        <EnvFieldEditor
                          key={field.key}
                          entity={entry.entity}
                          componentName={component.name}
                          field={field}
                          locale={i18n.language}
                          label={field.key}
                          onChange={updateField}
                        />
                      ))}
                    </div>
                  </CollapsibleSection>
                ))}
              </div>
            ))}
          </div>
        </div>
      </FloatingMenu>
    </div>
  );

  return toolbarHost ? createPortal(control, toolbarHost) : null;
}
