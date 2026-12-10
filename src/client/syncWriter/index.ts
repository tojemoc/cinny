/*
Cinny Project
Copyright 2021-present Ajay Bura
SPDX-License-Identifier: AGPL-3.0-only
https://cinny.in

Please see LICENSE file in root of repository for full details.
*/

import { GetSyncOK } from 'neurone/lib/api/matrix/client/v3/sync';
import { PresenceEvent, StatusContent } from 'neurone/lib/api/types';
import { ClientContext } from '../context';
import {
  deleteInviteRooms,
  deleteJoinRooms,
  deleteKnockRooms,
  deleteLeaveRooms,
  getStaleJoinRooms,
  getStaleInviteRooms,
  getStaleKnockRooms,
  getStaleLeaveRooms,
  writeAccountData,
  writeInviteRoomState,
  writeJoinAccountData,
  writeJoinRoomLatestEvent,
  writeJoinRoomMember,
  writeJoinRoomState,
  writeJoinRoomSummary,
  writeKnockRoomState,
  writeLeaveAccountData,
  writeLeaveRoomState,
  writePresence,
  writeReadReceipt,
  writeUnreadNotifications,
  writeUnreadThreadNotifications,
  writeJoinRoomSticky,
} from './utils';
import { sessionValue } from '../storage/collections';

/**
 * Utility function to find common element between two arrays
 */
const common = <T>(arr1: T[], arr2: T[]): T[] => arr1.filter((item) => arr2.includes(item));

export const writeSync = async (
  ct: ClientContext,
  data: GetSyncOK,
  now: number,
  completed: Set<string>
): Promise<void> => {
  const { account_data: accountData, rooms, presence } = data;

  const run = async (stage: string, task: () => Promise<unknown>): Promise<void> => {
    if (completed.has(stage)) return;
    await task();
    completed.add(stage);
  };

  if (accountData?.events && accountData.events.length > 0) {
    const { events } = accountData;
    await run('accountData', () => writeAccountData(ct, events));
  }

  const { join, invite, knock, leave } = rooms ?? {};

  if (join) {
    const joinRooms = Object.keys(join);
    const newRooms = joinRooms.filter((r) => !ct.rooms.join.read.includes(r));

    if (newRooms.length > 0) {
      await run('join:pendingMemberRooms', () =>
        ct.storage.sessionValue.write.put({
          id: sessionValue.pendingMemberRooms.id,
          value: ct.pendingMemberRooms.read.concat(newRooms),
        })
      );
    }

    await run('join:deleteJoinRooms', () =>
      deleteJoinRooms(ct, getStaleJoinRooms(ct, joinRooms, join))
    );
    await run('join:deleteInviteRooms', () =>
      deleteInviteRooms(ct, common(joinRooms, ct.rooms.invite.read))
    );
    await run('join:deleteKnockRooms', () =>
      deleteKnockRooms(ct, common(joinRooms, ct.rooms.knock.read))
    );
    await run('join:deleteLeaveRooms', () =>
      deleteLeaveRooms(ct, common(joinRooms, ct.rooms.leave.read))
    );

    await run('join:accountData', () => writeJoinAccountData(ct, joinRooms, join));
    await run('join:summary', () => writeJoinRoomSummary(ct, joinRooms, join));
    await run('join:state', () => writeJoinRoomState(ct, joinRooms, join));
    await run('join:sticky', () => writeJoinRoomSticky(ct, joinRooms, join, now));
    await run('join:member', () => writeJoinRoomMember(ct, joinRooms, join));
    await run('join:latestEvent', () => writeJoinRoomLatestEvent(ct, joinRooms, join, true));

    await run('join:readReceipt', () => writeReadReceipt(ct, joinRooms, join));

    await run('join:unreadNotifications', () => writeUnreadNotifications(ct, joinRooms, join));
    await run('join:unreadThreadNotifications', () =>
      writeUnreadThreadNotifications(ct, joinRooms, join)
    );
  }

  if (invite) {
    const inviteRooms = Object.keys(invite);

    await run('invite:deleteInviteRooms', () =>
      deleteInviteRooms(ct, getStaleInviteRooms(ct, inviteRooms, invite))
    );
    await run('invite:deleteJoinRooms', () =>
      deleteJoinRooms(ct, common(inviteRooms, ct.rooms.join.read))
    );
    await run('invite:deleteKnockRooms', () =>
      deleteKnockRooms(ct, common(inviteRooms, ct.rooms.knock.read))
    );
    await run('invite:deleteLeaveRooms', () =>
      deleteLeaveRooms(ct, common(inviteRooms, ct.rooms.leave.read))
    );

    await run('invite:state', () => writeInviteRoomState(ct, inviteRooms, invite));
  }

  if (knock) {
    const knockRooms = Object.keys(knock);

    await run('knock:deleteKnockRooms', () =>
      deleteKnockRooms(ct, getStaleKnockRooms(ct, knockRooms, knock))
    );
    await run('knock:deleteJoinRooms', () =>
      deleteJoinRooms(ct, common(knockRooms, ct.rooms.join.read))
    );
    await run('knock:deleteInviteRooms', () =>
      deleteInviteRooms(ct, common(knockRooms, ct.rooms.invite.read))
    );
    await run('knock:deleteLeaveRooms', () =>
      deleteLeaveRooms(ct, common(knockRooms, ct.rooms.leave.read))
    );

    await run('knock:state', () => writeKnockRoomState(ct, knockRooms, knock));
  }

  if (leave) {
    const leaveRooms = Object.keys(leave);

    await run('leave:deleteLeaveRooms', () =>
      deleteLeaveRooms(ct, getStaleLeaveRooms(ct, leaveRooms, leave))
    );
    await run('leave:deleteJoinRooms', () =>
      deleteJoinRooms(ct, common(leaveRooms, ct.rooms.join.read))
    );
    await run('leave:deleteInviteRooms', () =>
      deleteInviteRooms(ct, common(leaveRooms, ct.rooms.invite.read))
    );
    await run('leave:deleteKnockRooms', () =>
      deleteKnockRooms(ct, common(leaveRooms, ct.rooms.knock.read))
    );

    await run('leave:accountData', () => writeLeaveAccountData(ct, leaveRooms, leave));
    await run('leave:state', () => writeLeaveRoomState(ct, leaveRooms, leave));
  }

  if (presence?.events) {
    const presenceEvents = presence.events.filter(
      (event) => event.type === 'm.presence'
    ) as PresenceEvent<StatusContent>[];

    await run('presence', () => writePresence(ct, presenceEvents));
  }
};
