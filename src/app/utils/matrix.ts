/*
Cinny Project
Copyright 2021-present Ajay Bura
SPDX-License-Identifier: AGPL-3.0-only
https://cinny.in

Please see LICENSE file in root of repository for full details.
*/

import {
  EncryptedAttachmentInfo,
  decryptAttachment,
  encryptAttachment,
} from 'browser-encrypt-attachment';
import to from 'await-to-js';
import { putAccountData } from 'neurone/lib/api/matrix/client/v3/user';
import { MatrixError } from 'neurone/lib/matrix-request';
import { IImageInfo, IThumbnailContent, IVideoInfo } from '../../types/matrix/common';
import { AccountDataType } from '../../types/matrix/accountData';
import { ClientContext } from '../../client/context';
import { JoinRoomMemberObject } from '../../client/storage/collections';
import { rError } from '../../client/reader';

const DOMAIN_REGEX = /\b(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}\b/;

export const isServerName = (serverName: string): boolean => DOMAIN_REGEX.test(serverName);

const matchMxId = (id: string): RegExpMatchArray | null => id.match(/^([@$+#])([^\s:]+):(\S+)$/);

const validMxId = (id: string): boolean => !!matchMxId(id);

export const getMxIdServer = (userId: string): string | undefined => matchMxId(userId)?.[3];

export const getMxIdLocalPart = (userId: string): string | undefined => matchMxId(userId)?.[2];

export const isUserId = (id: string): boolean => validMxId(id) && id.startsWith('@');

export const isRoomId = (id: string): boolean => id.startsWith('!');

export const isRoomAlias = (id: string): boolean => validMxId(id) && id.startsWith('#');

export const getImageInfo = (img: HTMLImageElement, fileOrBlob: File | Blob): IImageInfo => {
  const info: IImageInfo = {};
  info.w = img.width;
  info.h = img.height;
  info.mimetype = fileOrBlob.type;
  info.size = fileOrBlob.size;
  return info;
};

export const getVideoInfo = (video: HTMLVideoElement, fileOrBlob: File | Blob): IVideoInfo => {
  const info: IVideoInfo = {};
  info.duration = Number.isNaN(video.duration) ? undefined : Math.floor(video.duration * 1000);
  info.w = video.videoWidth;
  info.h = video.videoHeight;
  info.mimetype = fileOrBlob.type;
  info.size = fileOrBlob.size;
  return info;
};

export const getThumbnailContent = (thumbnailInfo: {
  thumbnail: File | Blob;
  encInfo: EncryptedAttachmentInfo | undefined;
  mxc: string;
  width: number;
  height: number;
}): IThumbnailContent => {
  const { thumbnail, encInfo, mxc, width, height } = thumbnailInfo;

  const content: IThumbnailContent = {
    thumbnail_info: {
      mimetype: thumbnail.type,
      size: thumbnail.size,
      w: width,
      h: height,
    },
  };
  if (encInfo) {
    content.thumbnail_file = {
      ...encInfo,
      url: mxc,
    };
  } else {
    content.thumbnail_url = mxc;
  }
  return content;
};

export const encryptFile = async (
  file: File | Blob
): Promise<{
  encInfo: EncryptedAttachmentInfo;
  file: File;
  originalFile: File | Blob;
}> => {
  const dataBuffer = await file.arrayBuffer();
  const encryptedAttachment = await encryptAttachment(dataBuffer);
  const encFile = new File(
    [encryptedAttachment.data],
    file instanceof File ? file.name : 'Untitled',
    {
      type: file.type,
    }
  );
  return {
    encInfo: encryptedAttachment.info,
    file: encFile,
    originalFile: file,
  };
};

const FLOE_VERSIONS = ['com.beeper.floe.v1', 'v3'];
const FLOE_ENCODED_PARAMS = new Uint8Array([0, 0, 0, 0, 16, 0, 0, 0, 0, 32]);
const FLOE_HEADER_LEN = 74;
const FLOE_KEY_LEN = 32;
const FLOE_IV_LEN = 32;
const FLOE_ENC_SEG_LEN = 4096;
const FLOE_SEG_OVERHEAD = 32;
const FLOE_AEAD_IV_LEN = 12;
const FLOE_MASK_ROTATION = 2 ** 20;
const FLOE_AAD = new Uint8Array();
const textEncoder = new TextEncoder();
const FLOE_DEK_PURPOSE = textEncoder.encode('DEK:');
const FLOE_HEADER_TAG_PURPOSE = textEncoder.encode('HEADER_TAG:');
const FLOE_MESSAGE_KEY_PURPOSE = textEncoder.encode('MESSAGE_KEY:');

const concatBytes = (...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const result = new Uint8Array(arrays.reduce((len, array) => len + array.length, 0));
  let offset = 0;
  arrays.forEach((array) => {
    result.set(array, offset);
    offset += array.length;
  });
  return result;
};

const uint64Bytes = (value: number): Uint8Array<ArrayBuffer> => {
  const result = new Uint8Array(8);
  new DataView(result.buffer).setBigUint64(0, BigInt(value), false);
  return result;
};

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    // eslint-disable-next-line no-bitwise
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
};

const decodeBase64 = (value: string): Uint8Array<ArrayBuffer> => {
  const paddedValue = value + '='.repeat((4 - (value.length % 4)) % 4);
  const binaryString = window.atob(paddedValue);
  const result = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i += 1) {
    result[i] = binaryString.charCodeAt(i);
  }
  return result;
};

const hkdfExpandSha384 = async (
  keyData: Uint8Array<ArrayBuffer>,
  info: Uint8Array,
  length: number
): Promise<Uint8Array<ArrayBuffer>> => {
  const key = await window.crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-384' },
    false,
    ['sign']
  );
  const result = await window.crypto.subtle.sign(
    'HMAC',
    key,
    concatBytes(info, new Uint8Array([1]))
  );
  return new Uint8Array(result).slice(0, length);
};

const floeKdf = (
  key: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  purpose: Uint8Array,
  length: number
): Promise<Uint8Array<ArrayBuffer>> =>
  hkdfExpandSha384(key, concatBytes(FLOE_ENCODED_PARAMS, iv, purpose, FLOE_AAD), length);

const floeSegmentKey = (
  messageKey: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  segmentNumber: number
): Promise<Uint8Array<ArrayBuffer>> => {
  const maskedSegmentNumber = segmentNumber - (segmentNumber % FLOE_MASK_ROTATION);
  return floeKdf(
    messageKey,
    iv,
    concatBytes(FLOE_DEK_PURPOSE, uint64Bytes(maskedSegmentNumber)),
    32
  );
};

const segmentAad = (segmentNumber: number, lastSegment: boolean): Uint8Array<ArrayBuffer> =>
  concatBytes(uint64Bytes(segmentNumber), new Uint8Array([lastSegment ? 1 : 0]));

const decryptFloeAttachment = async (
  dataBuffer: ArrayBuffer,
  encInfo: object
): Promise<ArrayBuffer> => {
  const info = encInfo as Record<string, unknown>;
  if (typeof info.floe_key !== 'string' || typeof info.floe_header !== 'string') {
    throw new Error('Invalid FLOE info. Missing floe_key or floe_header');
  }

  const key = decodeBase64(info.floe_key);
  const header = decodeBase64(info.floe_header);
  if (key.length !== FLOE_KEY_LEN) {
    throw new Error('Invalid FLOE key');
  }
  if (header.length !== FLOE_HEADER_LEN) {
    throw new Error('Invalid FLOE header');
  }
  if (!bytesEqual(header.subarray(0, FLOE_ENCODED_PARAMS.length), FLOE_ENCODED_PARAMS)) {
    throw new Error('Unsupported FLOE parameters');
  }

  const iv = header.subarray(FLOE_ENCODED_PARAMS.length, FLOE_ENCODED_PARAMS.length + FLOE_IV_LEN);
  const headerTag = header.subarray(FLOE_ENCODED_PARAMS.length + FLOE_IV_LEN);
  const expectedHeaderTag = await floeKdf(key, iv, FLOE_HEADER_TAG_PURPOSE, 32);
  if (!bytesEqual(headerTag, expectedHeaderTag)) {
    throw new Error('Invalid FLOE header tag');
  }
  const messageKey = await floeKdf(key, iv, FLOE_MESSAGE_KEY_PURPOSE, 48);

  const ciphertext = new Uint8Array(dataBuffer);
  if (ciphertext.length === 0) {
    throw new Error('Invalid FLOE ciphertext');
  }

  const plaintextParts: Uint8Array<ArrayBuffer>[] = [];
  let plaintextLength = 0;
  let segmentNumber = 0;
  let cachedKeyGroup = 0;
  let cachedAeadKey = await window.crypto.subtle.importKey(
    'raw',
    await floeSegmentKey(messageKey, iv, 0),
    'AES-GCM',
    false,
    ['decrypt']
  );
  for (let offset = 0; offset < ciphertext.length; offset += FLOE_ENC_SEG_LEN) {
    const end = Math.min(offset + FLOE_ENC_SEG_LEN, ciphertext.length);
    const segment = ciphertext.subarray(offset, end);
    const lastSegment = end === ciphertext.length;
    if (segment.length < FLOE_SEG_OVERHEAD) {
      throw new Error('Invalid FLOE segment length');
    }

    const segmentPrefix = new DataView(segment.buffer, segment.byteOffset, 4).getUint32(0, false);
    if (
      (lastSegment && segmentPrefix !== segment.length) ||
      (!lastSegment && segmentPrefix !== 0xffffffff)
    ) {
      throw new Error('Invalid FLOE segment prefix');
    }

    const encryptedSegment = segment.subarray(4);
    const keyGroup = Math.floor(segmentNumber / FLOE_MASK_ROTATION);
    if (keyGroup !== cachedKeyGroup) {
      // eslint-disable-next-line no-await-in-loop
      const segmentKey = await floeSegmentKey(messageKey, iv, segmentNumber);
      // eslint-disable-next-line no-await-in-loop
      cachedAeadKey = await window.crypto.subtle.importKey('raw', segmentKey, 'AES-GCM', false, [
        'decrypt',
      ]);
      cachedKeyGroup = keyGroup;
    }
    // eslint-disable-next-line no-await-in-loop
    const plaintext = await window.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: encryptedSegment.subarray(0, FLOE_AEAD_IV_LEN),
        additionalData: segmentAad(segmentNumber, lastSegment),
      },
      cachedAeadKey,
      encryptedSegment.subarray(FLOE_AEAD_IV_LEN)
    );
    const plaintextPart = new Uint8Array(plaintext);
    plaintextParts.push(plaintextPart);
    plaintextLength += plaintextPart.length;
    segmentNumber += 1;
  }

  const hashes = info.hashes as Record<string, unknown> | undefined;
  const sha256 = hashes?.sha256;
  if (sha256 !== undefined && typeof sha256 !== 'string') {
    throw new Error('Invalid SHA-256 digest');
  }
  if (typeof sha256 === 'string' && sha256.length > 0) {
    const digest = await window.crypto.subtle.digest('SHA-256', ciphertext);
    if (!bytesEqual(new Uint8Array(digest), decodeBase64(sha256))) {
      throw new Error('Mismatched SHA-256 digest');
    }
  }

  const output = new Uint8Array(plaintextLength);
  let outputOffset = 0;
  plaintextParts.forEach((part) => {
    output.set(part, outputOffset);
    outputOffset += part.length;
  });
  return output.buffer;
};

export const decryptFile = async (
  dataBuffer: ArrayBuffer,
  type: string,
  encInfo: object
): Promise<Blob> => {
  const version = (encInfo as Record<string, unknown>).v;
  const dataArray =
    typeof version === 'string' && FLOE_VERSIONS.includes(version)
      ? await decryptFloeAttachment(dataBuffer, encInfo)
      : await decryptAttachment(dataBuffer, encInfo as EncryptedAttachmentInfo);
  const blob = new Blob([dataArray], { type });
  return blob;
};

export type UploadContent = File | Blob;

export const getUserDirectRooms = (ct: ClientContext, userId: string): string[] => {
  const rooms = Object.keys(ct.roomToSummary.read);
  const directRooms = rooms.filter((roomId) => {
    const summary = ct.roomToSummary.read.get(roomId);
    const heroes = summary?.['m.heroes'];
    return (
      Array.isArray(heroes) &&
      heroes.length === 1 &&
      heroes[1] === userId &&
      ct.directRooms.read.has(roomId)
    );
  });

  return directRooms;
};

export const guessDmRoomUserId = (members: JoinRoomMemberObject[], myUserId: string): string => {
  let oldestMemberTs: number | undefined;
  let oldestMember: JoinRoomMemberObject | undefined;

  const pickOldestMember = (member: JoinRoomMemberObject) => {
    if (member.userId === myUserId) return;

    if (oldestMemberTs === undefined || member.event.origin_server_ts < oldestMemberTs) {
      oldestMember = member;
      oldestMemberTs = member.event.origin_server_ts;
    }
  };

  members.forEach(pickOldestMember);

  return oldestMember?.userId ?? myUserId;
};

const getUserIdToRoomIds = (content?: Record<string, unknown>): Record<string, string[]> => {
  const userIdToRoomIds: Record<string, string[]> = {};

  if (typeof content === 'object' && content) {
    Object.keys(content).forEach((uId) => {
      const roomIds = content[uId];
      if (Array.isArray(roomIds)) {
        userIdToRoomIds[uId] = roomIds.filter((rId) => typeof rId === 'string');
      }
    });
  }
  return userIdToRoomIds;
};
export const addRoomIdToMDirect = async (
  ct: ClientContext,
  roomId: string,
  userId: string
): Promise<void> => {
  const mDirectsEventObj = await ct.storage.accountData.read.get(AccountDataType.Direct);
  const content = mDirectsEventObj?.event.content as Record<string, unknown> | undefined;
  const userIdToRoomIds = getUserIdToRoomIds(content);

  // remove it from the lists of any others users
  // (it can only be a DM room for one person)
  Object.keys(userIdToRoomIds).forEach((targetUserId) => {
    const roomIds = userIdToRoomIds[targetUserId];

    if (targetUserId !== userId) {
      const indexOfRoomId = roomIds.indexOf(roomId);
      if (indexOfRoomId > -1) {
        roomIds.splice(indexOfRoomId, 1);
      }
    }
  });

  const roomIds = userIdToRoomIds[userId] || [];
  if (roomIds.indexOf(roomId) === -1) {
    roomIds.push(roomId);
  }
  userIdToRoomIds[userId] = roomIds;

  await ct.requestAuthJSON(
    putAccountData({
      pathParams: { userId: ct.session.userId, type: AccountDataType.Direct },
      body: userIdToRoomIds,
    })
  );
};

export const removeRoomIdFromMDirect = async (ct: ClientContext, roomId: string): Promise<void> => {
  const mDirectsEventObj = await ct.storage.accountData.read.get(AccountDataType.Direct);
  const content = mDirectsEventObj?.event.content as Record<string, unknown> | undefined;
  const userIdToRoomIds = getUserIdToRoomIds(content);

  Object.keys(userIdToRoomIds).forEach((targetUserId) => {
    const roomIds = userIdToRoomIds[targetUserId];
    const indexOfRoomId = roomIds.indexOf(roomId);
    if (indexOfRoomId > -1) {
      roomIds.splice(indexOfRoomId, 1);
    }
  });

  await ct.requestAuthJSON(
    putAccountData({
      pathParams: { userId: ct.session.userId, type: AccountDataType.Direct },
      body: userIdToRoomIds,
    })
  );
};

export const downloadMedia = async (src: string): Promise<Blob> => {
  // this request is authenticated by service worker
  const res = await fetch(src, { method: 'GET' });
  const blob = await res.blob();
  return blob;
};

export const downloadEncryptedMedia = async (
  src: string,
  decryptContent: (buf: ArrayBuffer) => Promise<Blob>
): Promise<Blob> => {
  const encryptedContent = await downloadMedia(src);
  const decryptedContent = await decryptContent(await encryptedContent.arrayBuffer());

  return decryptedContent;
};

export const rateLimitedActions = async <T>(
  data: T[],
  callback: (item: T, index: number) => Promise<MatrixError | undefined>,
  maxRetryCount?: number
) => {
  let retryCount = 0;

  let actionInterval = 0;

  const sleepForMs = (ms: number) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  const performAction = async (dataItem: T, index: number) => {
    const [, err] = await to<MatrixError | undefined>(callback(dataItem, index));

    if (err?.status === 429) {
      if (retryCount === maxRetryCount) {
        return;
      }

      const retryAfterMs = rError.retryAfterMs(err.data) ?? undefined;
      const waitMS = retryAfterMs ?? 3000;
      actionInterval = waitMS * 1.5;
      await sleepForMs(waitMS);
      retryCount += 1;

      await performAction(dataItem, index);
    }
  };

  for (let i = 0; i < data.length; i += 1) {
    const dataItem = data[i];
    retryCount = 0;
    // eslint-disable-next-line no-await-in-loop
    await performAction(dataItem, i);
    if (actionInterval > 0) {
      // eslint-disable-next-line no-await-in-loop
      await sleepForMs(actionInterval);
    }
  }
};

export const knockSupported = (version: string): boolean => {
  const unsupportedVersion = ['1', '2', '3', '4', '5', '6'];
  return !unsupportedVersion.includes(version);
};
export const restrictedSupported = (version: string): boolean => {
  const unsupportedVersion = ['1', '2', '3', '4', '5', '6', '7'];
  return !unsupportedVersion.includes(version);
};
export const knockRestrictedSupported = (version: string): boolean => {
  const unsupportedVersion = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  return !unsupportedVersion.includes(version);
};
export const creatorsSupported = (version: string): boolean => {
  const unsupportedVersion = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'];
  return !unsupportedVersion.includes(version);
};
