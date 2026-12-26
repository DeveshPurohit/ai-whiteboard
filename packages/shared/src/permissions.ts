import type { Role } from './types.js';

export const ROLE_RANK: Record<Role, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
  owner: 4,
};

export function isValidRole(value: unknown): value is Role {
  return (
    value === 'owner' ||
    value === 'editor' ||
    value === 'commenter' ||
    value === 'viewer'
  );
}

export function hasRole(actual: Role | null | undefined, required: Role): boolean {
  if (!actual) return false;
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export const canRead = (role: Role | null | undefined): boolean => hasRole(role, 'viewer');
export const canComment = (role: Role | null | undefined): boolean => hasRole(role, 'commenter');
export const canEdit = (role: Role | null | undefined): boolean => hasRole(role, 'editor');
export const canManage = (role: Role | null | undefined): boolean => hasRole(role, 'owner');
