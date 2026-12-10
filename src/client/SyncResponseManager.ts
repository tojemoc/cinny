/*
Cinny Project
Copyright 2021-present Ajay Bura
SPDX-License-Identifier: AGPL-3.0-only
https://cinny.in

Please see LICENSE file in root of repository for full details.
*/

import { GetSyncOK, JoinRoom } from 'neurone/lib/api/matrix/client/v3/sync';
import { ObservableValue } from 'neurone/lib/utils/observable';
import { EncryptionSyncChanges } from 'neurone/lib/crypto/machine';
import { Disposable, Disposer } from 'neurone/lib/utils/disposable';
import {
  ProcessedToDeviceEvent,
  ToDeviceDecrypted,
  ToDevicePlainText,
} from 'neurone/lib/crypto/machine/events';
import { roomState } from 'neurone/lib/utils/sync/v3/join';
import { ObjectReader } from 'neurone/lib/utils';
import { InboundVerification, OutboundVerification } from 'neurone/lib/crypto/machine/verification';
import to from 'await-to-js';
import { ClientContext } from './context';
import { writeSync } from './syncWriter';
import { sessionValue } from './storage/collections';
import { syncLatestEvent } from './syncLatestEvent';
import { SyncValue } from './sync';

export type SyncResponseManagerCallbacks = {
  onWriteComplete: () => void;
  onSyncToken: (token: string) => void;
  onVerificationRequest: (verificationFlow: OutboundVerification | InboundVerification) => void;
  onToDeviceEvents: (toDeviceEvents: ProcessedToDeviceEvent[]) => void;
};

export class SyncResponseManager implements Disposable {
  private firstSync = true;

  private readonly ct: ClientContext;

  private readonly syncTokenObservable: ObservableValue<string | undefined>;

  private readonly callbacks: SyncResponseManagerCallbacks;

  private readonly disposer = new Disposer();

  private readonly retryAbortController = new AbortController();

  private stopped = false;

  constructor(
    ct: ClientContext,
    syncTokenObservable: ObservableValue<string | undefined>,
    callbacks: SyncResponseManagerCallbacks
  ) {
    this.ct = ct;
    this.syncTokenObservable = syncTokenObservable;
    this.callbacks = callbacks;

    this.disposer.collect(this.ct.sync.observable.subscribe(this.handleSync.bind(this)));
  }

  private async handleSync(syncValue: SyncValue) {
    const [, response] = syncValue ?? [];
    if (!response) return;

    const processed = await this.processResponse(response);
    if (!processed) return;

    queueMicrotask(() => {
      this.callbacks.onSyncToken(response.next_batch);
    });
  }

  private waitForRetry(attempt: number): Promise<void> {
    const delay = Math.min(1000 * 2 ** attempt, 30000);
    if (this.retryAbortController.signal.aborted) return Promise.resolve();

    return new Promise((resolve) => {
      const { signal } = this.retryAbortController;
      let timeout: ReturnType<typeof setTimeout>;
      const handleAbort = () => {
        clearTimeout(timeout);
        resolve();
      };
      timeout = setTimeout(() => {
        signal.removeEventListener('abort', handleAbort);
        resolve();
      }, delay);
      signal.addEventListener('abort', handleAbort, { once: true });
    });
  }

  private async processResponse(response: GetSyncOK): Promise<boolean> {
    let prepared = false;
    let written = false;
    let attempt = 0;
    const receivedAt = Date.now();

    while (!this.stopped) {
      try {
        if (!prepared) {
          // eslint-disable-next-line no-await-in-loop
          await this.beforeWrite(response);
          prepared = true;
        }
        if (!written) {
          // eslint-disable-next-line no-await-in-loop
          await writeSync(this.ct, response, receivedAt);
          written = true;
        }
        // eslint-disable-next-line no-await-in-loop
        await this.afterWrite(response.next_batch);

        return !this.stopped;
      } catch (error) {
        console.error('Failed to write sync properly! Retrying...');
        console.error(error);

        // eslint-disable-next-line no-await-in-loop
        await this.waitForRetry(attempt);
        attempt += 1;
      }
    }

    return false;
  }

  private async beforeWrite(data: GetSyncOK) {
    const encryptionChanges: EncryptionSyncChanges = {
      toDeviceEvents: data.to_device?.events,
      deviceLists: data.device_lists,
      oneTimeKeysCounts: data.device_one_time_keys_count,
      unusedFallbackKeys: data.device_unused_fallback_key_types,
    };

    const proccessedToDeviceEvents = await this.ct.machine.syncChanges.receive(encryptionChanges);
    proccessedToDeviceEvents
      .filter((e) => e instanceof ToDeviceDecrypted || e instanceof ToDevicePlainText)
      .forEach((proccessedEvent) => {
        this.ct.machine.verificationManager.receiveToDeviceEvent(proccessedEvent.event, (v) =>
          this.callbacks.onVerificationRequest(v)
        );
      });

    this.callbacks.onToDeviceEvents(proccessedToDeviceEvents);
    // TODO: room key bundle detection from to device events;

    const encryptedRooms = this.filterEncryptedRoomResponse(data.rooms?.join ?? {});
    const users = this.filterUsersToTrack(encryptedRooms);
    await this.ct.machine.userTracker.track(users);

    await this.ct.machine.outgoingRequests.processAll();
  }

  private async afterWrite(nextBatch: string) {
    this.callbacks.onWriteComplete();

    await this.ct.machine.outgoingRequests.processAll();

    const currentSyncToken = this.syncTokenObservable.read;
    await this.ct.storage.sessionValue.write.put({
      id: sessionValue.syncToken.id,
      value: nextBatch,
    });

    if (this.firstSync) {
      const [err] = await to(syncLatestEvent(this.ct, currentSyncToken));
      if (err) console.error(err);
      this.firstSync = false;
    }
  }

  private filterEncryptedRoomResponse(join: Record<string, JoinRoom>): Array<[string, JoinRoom]> {
    const rooms = Object.entries(join).filter(([roomId, room]) => {
      const encrypted = roomState(room).some((event) => event.type === 'm.room.encryption');

      return encrypted || this.ct.encryptedRooms.read.has(roomId);
    });

    return rooms;
  }

  private filterUsersToTrack(rooms: Array<[string, JoinRoom]>): string[] {
    const userIds = new Set<string>();

    rooms.forEach(([roomId, room]) => {
      roomState(room)
        .filter((event) => event.type === 'm.room.member')
        .forEach((event) => {
          const membership = ObjectReader.string(event.content, 'membership');

          const encryptForInvited = this.ct.roomToHistoryVisibility.read.get(roomId) !== 'joined';

          if (membership === 'join' || (membership === 'invite' && encryptForInvited)) {
            userIds.add(event.state_key);
          }
        });
    });

    return Array.from(userIds);
  }

  dispose(): void {
    this.stopped = true;
    this.retryAbortController.abort();
    this.disposer.run();
  }
}
