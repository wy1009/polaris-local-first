import type { World } from '../../types/domain';

export function shouldShowWorldSwitchVeil(activeWorld: World, showWorldSwitchHandle: boolean) {
  return showWorldSwitchHandle && activeWorld !== 'group';
}
