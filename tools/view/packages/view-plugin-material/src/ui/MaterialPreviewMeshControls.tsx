import { Button, IconButton, Tooltip } from '@forgeax/view-components';
import { Box, CircleDot, Cylinder, Globe2, Square } from 'lucide-react';
import type { MaterialPreviewBackdrop, MaterialPreviewMesh } from '@forgeax/view-workspace-core/contract';
import { useTranslation } from '../i18n/useTranslation';

const choices = [{ mesh: 'sphere', icon: Globe2 }, { mesh: 'shaderball', icon: CircleDot },
  { mesh: 'cylinder', icon: Cylinder }, { mesh: 'plane', icon: Square }, { mesh: 'cube', icon: Box }] as const;
const backdrops = ['grey', 'dark', 'checker'] as const;

export function MaterialPreviewMeshControls({ mesh, backdrop, disabled, onChange, onBackdropChange }: {
  mesh?: MaterialPreviewMesh;
  backdrop?: MaterialPreviewBackdrop;
  disabled: boolean;
  onChange: (mesh: MaterialPreviewMesh) => void;
  onBackdropChange?: (backdrop: MaterialPreviewBackdrop) => void;
}) {
  const { t } = useTranslation();
  return <>
    <div className="fx-material-mesh-controls" role="group" aria-label={t('material.previewMesh')}>
      {choices.map(({ mesh: choice, icon: Icon }) => <Tooltip key={choice} title={t(`material.mesh.${choice}`)} placement="bottom" portaled>
        <IconButton label={t(`material.mesh.${choice}`)} title="" icon={<Icon className="fx-icon" />} size="compact"
          variant={mesh === choice ? 'primary' : 'secondary'} aria-pressed={mesh === choice}
          data-testid={`material-mesh-${choice}`} disabled={disabled} onClick={() => onChange(choice)} />
      </Tooltip>)}
    </div>
    {onBackdropChange ? <div className="fx-material-backdrop-controls" role="group" aria-label={t('material.backdropLabel')}>
      {backdrops.map(choice => <Button key={choice} size="compact"
        variant={backdrop === choice ? 'primary' : 'secondary'} aria-pressed={backdrop === choice}
        data-testid={`material-backdrop-${choice}`} disabled={disabled} onClick={() => onBackdropChange(choice)}>
        {t(`material.backdrop.${choice}`)}
      </Button>)}
    </div> : null}
  </>;
}
