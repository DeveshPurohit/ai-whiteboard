import type { Role } from '@mirro/shared';
import { isValidRole } from '@mirro/shared';
import type { DbClient } from './db.js';
import type { TokenPayload } from './auth.js';

export async function resolveBoardRole(
  db: DbClient,
  boardId: string,
  user: TokenPayload | null,
  shareToken?: string | null
): Promise<Role | null> {
  const boardRes = await db.query<{
    id: string;
    share_enabled: boolean;
    share_token: string | null;
    share_role: string;
  }>(
    `SELECT id, share_enabled, share_token, share_role FROM boards WHERE id = $1`,
    [boardId]
  );
  if (boardRes.rows.length === 0) return null;
  const board = boardRes.rows[0];

  if (user) {
    const memberRes = await db.query<{ role: string }>(
      `SELECT role FROM board_members WHERE board_id = $1 AND user_id = $2`,
      [boardId, user.sub]
    );
    if (memberRes.rows.length > 0 && isValidRole(memberRes.rows[0].role)) {
      return memberRes.rows[0].role;
    }
  }

  if (
    shareToken &&
    board.share_enabled &&
    board.share_token &&
    shareToken === board.share_token &&
    isValidRole(board.share_role)
  ) {
    return board.share_role;
  }

  return null;
}

export async function boardExists(db: DbClient, boardId: string): Promise<boolean> {
  const res = await db.query(`SELECT 1 FROM boards WHERE id = $1`, [boardId]);
  return res.rows.length > 0;
}
