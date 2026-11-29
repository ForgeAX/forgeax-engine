import { ChevronDown, Layers } from 'lucide-react';
import { Button, MenuDropdown, Tooltip, type MenuItem } from './components';

export type ViewportOutputMenuMode =
  | 'lit'
  | 'lighting-only'
  | 'overview'
  | 'base-color'
  | 'world-normal'
  | 'geometric-normal'
  | 'metallic'
  | 'roughness'
  | 'material-ao'
  | 'screen-ao'
  | 'emissive'
  | 'depth';

export interface ViewportOutputMenuLabels {
  readonly title: string;
  readonly description: string;
  readonly groupLighting: string;
  readonly groupBuffers: string;
  readonly unavailable: string;
  readonly modes: Readonly<Record<ViewportOutputMenuMode, string>>;
}

export interface ViewportOutputMenuProps {
  readonly value: ViewportOutputMenuMode;
  readonly labels: ViewportOutputMenuLabels;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly unavailable?: boolean;
  readonly caveats?: readonly string[];
  readonly testId?: string;
  readonly onSelect: (mode: ViewportOutputMenuMode) => void;
}

const LIGHTING_MODES: readonly ViewportOutputMenuMode[] = ['lit', 'lighting-only'];
const BUFFER_MODES: readonly ViewportOutputMenuMode[] = [
  'overview',
  'base-color',
  'world-normal',
  'geometric-normal',
  'metallic',
  'roughness',
  'material-ao',
  'screen-ao',
  'emissive',
  'depth',
];

export function ViewportOutputMenu({
  value,
  labels,
  disabled = false,
  busy = false,
  unavailable = false,
  caveats = [],
  testId = 'viewport-output-menu',
  onSelect,
}: ViewportOutputMenuProps) {
  const activeLabel = labels.modes[value] ?? labels.modes.lit;
  const descriptionParts = [unavailable ? labels.unavailable : labels.description];
  if (caveats.length > 0) descriptionParts.push(caveats.join(', '));

  const itemFor = (mode: ViewportOutputMenuMode): MenuItem => ({
    id: `viewport-output-${mode}`,
    label: labels.modes[mode],
    selection: 'radio',
    checked: value === mode,
    disabled: disabled || busy,
    buttonProps: { 'data-output-mode': mode },
    onSelect: () => onSelect(mode),
  });

  const items: MenuItem[] = [
    { type: 'title', label: labels.groupLighting },
    ...LIGHTING_MODES.map(itemFor),
    { type: 'separator' },
    { type: 'title', label: labels.groupBuffers },
    ...BUFFER_MODES.map(itemFor),
  ];

  return (
    <Tooltip title={labels.title} description={descriptionParts.join(' — ')} placement="bottom" portaled>
      <MenuDropdown
        label={labels.title}
        align="start"
        items={items}
        trigger={
          <Button
            size="compact"
            variant={value === 'lit' ? 'secondary' : 'primary'}
            leadingIcon={<Layers className="fx-icon" />}
            trailingIcon={<ChevronDown className="fx-icon" />}
            disabled={disabled}
            aria-busy={busy}
            data-action="viewport.output"
            data-mode={value}
            data-testid={testId}
          >
            {activeLabel}
          </Button>
        }
      />
    </Tooltip>
  );
}
