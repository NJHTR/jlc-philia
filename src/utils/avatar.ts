const AVATAR_COUNT = 11;

export function avatarForId(id: number | string | null | undefined): string {
  const value = String(id ?? 'guest');
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  const avatarIndex = ((hash >>> 0) % AVATAR_COUNT) + 1;
  return `/assets/avatar/optimized/avatar-${String(avatarIndex).padStart(2, '0')}.webp`;
}
