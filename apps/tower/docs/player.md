# Tower Player

The hunter model, animations, gameplay systems, HUD and combat effects live in [the Tower player directory](../assets/player). The [scene adapter](../assets/player-adapter/clocktower-player-adapter.ts) connects them to the arena.

- **Zero Host Coupling**: all scene-specific concerns (spawn point, camera resolver, mode arbitration, surface/water ripple hooks, enemy lock sockets, damage receivers) are injected through `SoulsPlayerHostAdapter`.
- **Dark Souls III 1:1 Feel**: centered third-person camera with soft auto-follow, no-target recenter, 5-ray spring-arm wall collision, multi-socket lock-on with 1.2 s LOS hysteresis, Space 180 ms roll/backstep/sprint disambiguation, 320 ms action input buffer, 2H Claymore 12-move frame table, negative stamina debt, 70% physical block & guard-break, hyper-armor poise trades, and interruptible Estus flask.
- **Playable Ashen Hunter**: the original 23-node control rig drives a 61-joint GPU skin (including the belt flask), four character meshes and a separate 1.602 m greatsword. Both hand targets, hit detection and the trail follow the visible sword. The 25 existing states keep their frame timings and cancel windows.

## Animation authoring

The [motion Pack](../assets/player/ashen-hunter/hunter-motion.pack.ts) cooks the native animation takes directly from the player rig and action poses. From `apps/tower`, run `node assets/player/ashen-hunter/export.mjs <output-directory> --animated-only` to export the portable takes. [Historical visual QA](player-qa-report.md) records the original look and gameplay checks.
