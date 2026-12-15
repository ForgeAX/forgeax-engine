import { PlayerHud } from '../shared/player-protocol.ts';

/** HUD readout of the player state the World publishes, and the save button that commands it. */
export function installPlayerHud(root: ShadowRoot, port: MessagePort) {
  const part = (name: string) => root.querySelector<HTMLElement>(`[data-ui-part="${name}"]`);
  const height = part('hud-height'), speed = part('hud-speed'), ground = part('hud-ground');
  const saveButton = part('save-checkpoint');
  const checkpoint = part('checkpoint-status');
  const hud = PlayerHud.subscribe(port);
  const save = () => hud.send({ kind: 'save-checkpoint' });
  saveButton?.addEventListener('click', save);
  const release = hud.onState((state) => {
    if (checkpoint && state.checkpoint) checkpoint.textContent = state.checkpoint;
    if (!height || !speed || !ground) return;
    height.textContent = `Height ${state.height.toFixed(1)} m`;
    speed.textContent = `Speed ${state.speed.toFixed(1)} m/s`;
    ground.textContent = state.grounded ? 'On ground' : 'In air';
  });
  return { dispose: () => {
    release();
    hud.dispose();
    saveButton?.removeEventListener('click', save);
  } };
}
