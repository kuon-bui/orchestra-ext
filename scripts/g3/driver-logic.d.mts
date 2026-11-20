export function liveUpdateSeen(watch: { timeOriginAtStart?: number; timeOriginAtEnd?: number; states: string[] }): boolean;
export function clickPermission(o: { click: () => Promise<void>; stillShown: () => Promise<boolean> }): Promise<'answered' | 'gone'>;
