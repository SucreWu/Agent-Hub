import { lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { AttachmentError, MAX_ATTACHMENT_SIZE, attachmentPath, writeUpload } from '../attachments.js';
import type { UploadMetadata } from '../attachments.js';

const SERVER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type FileKey = { sessionId: string; id: string; filename: string };

class UnsafeAttachmentPath extends AttachmentError {
  constructor() {
    super('聊天附件路径无效', 409);
  }
}

function requireDirectory(directory: string, create = false): void {
  if (create) {
    try {
      mkdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (!lstatSync(directory).isDirectory() || realpathSync.native(directory) !== directory) {
    throw new UnsafeAttachmentPath();
  }
}

export class StandaloneChatFiles {
  private readonly dataDir: string;
  private readonly root: string;

  constructor(dataDir: string) {
    this.dataDir = realpathSync.native(dataDir);
    this.root = path.join(this.dataDir, 'standalone-chat-attachments');
  }

  private directory(sessionId: string, create = false): string {
    if (!SERVER_ID.test(sessionId)) throw new UnsafeAttachmentPath();
    const directory = path.join(this.root, sessionId);
    requireDirectory(this.dataDir);
    requireDirectory(this.root, create);
    requireDirectory(directory, create);
    return directory;
  }

  private filePath(directory: string, key: FileKey): string {
    if (!SERVER_ID.test(key.id)) throw new UnsafeAttachmentPath();
    return attachmentPath(directory, key.id, key.filename);
  }

  write(key: FileKey, stream: Readable, meta: UploadMetadata, options: {
    signal?: AbortSignal;
    onFileCreated: () => void;
  }): Promise<number> {
    const filePath = this.filePath(this.directory(key.sessionId, true), key);
    return writeUpload(filePath, stream, {
      contentLength: meta.contentLength,
      maxSize: MAX_ATTACHMENT_SIZE,
      verifyLength: true,
      ...options,
      assertDirectory: () => this.directory(key.sessionId),
    });
  }

  /** 核对真实路径、普通文件属性和当前长度后，提供服务端读取路径。 */
  getPath(key: FileKey, size: number): string | null {
    try {
      const filePath = this.filePath(this.directory(key.sessionId), key);
      const info = lstatSync(filePath);
      if (!info.isFile() || info.nlink !== 1 || info.size !== size || realpathSync.native(filePath) !== filePath) {
        return null;
      }
      return filePath;
    } catch (error) {
      if (error instanceof UnsafeAttachmentPath || (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** 只移除会话目录中的文件名，叶子为符号链接时移除链接本身。 */
  remove(key: FileKey): void {
    try {
      unlinkSync(this.filePath(this.directory(key.sessionId), key));
    } catch (error) {
      if (error instanceof UnsafeAttachmentPath || (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}
