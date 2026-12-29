export const MAX_IMAGES = 9;
export const MAX_IMAGE_BYTES = 800 * 1024;

export function chooseImages(existing: number): Promise<string[]> {
  const count = MAX_IMAGES - existing;
  if (count <= 0) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    uni.chooseImage({
      count,
      sourceType: ['album', 'camera'],
      sizeType: ['original'],
      success: ({ tempFilePaths }) => resolve([...tempFilePaths].slice(0, count)),
      fail: (error) => {
        if (error?.errMsg?.includes('cancel')) resolve([]);
        else reject(new Error('无法选择图片，请检查相册或相机权限'));
      },
    });
  });
}

export function imageSize(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().getFileInfo({
      filePath,
      success: ({ size }) => {
        if (Number.isSafeInteger(size) && size > 0) resolve(size);
        else reject(new Error('图片为空或已损坏'));
      },
      fail: () => reject(new Error('本机图片不可用，请重新选择')),
    });
  });
}

function imageInfo(src: string): Promise<UniApp.GetImageInfoSuccessData> {
  return new Promise((resolve, reject) => {
    uni.getImageInfo({
      src,
      success: resolve,
      fail: () => reject(new Error('无法识别图片，请更换图片')),
    });
  });
}

export async function compressTemporaryImage(src: string): Promise<string> {
  const { width, height } = await imageInfo(src);
  // 每次都从原图缩放，避免多轮重编码。质量参数本身不能保证文件大小。
  for (const [edge, quality] of [
    [2048, 85],
    [1440, 72],
    [960, 60],
    [640, 45],
  ]) {
    const tempFilePath = await new Promise<string>((resolve, reject) => {
      uni.compressImage({
        src,
        quality,
        ...(width >= height
          ? { compressedWidth: Math.min(edge, width) }
          : { compressedHeight: Math.min(edge, height) }),
        success: (result) => resolve(result.tempFilePath),
        fail: () => reject(new Error('图片压缩失败，请更换图片')),
      });
    });
    if ((await imageSize(tempFilePath)) > MAX_IMAGE_BYTES) continue;
    return tempFilePath;
  }
  throw new Error('图片压缩后仍超过 800 KB，请更换图片');
}

export async function persistImage(src: string): Promise<string> {
  const tempFilePath = await compressTemporaryImage(src);
  return new Promise<string>((resolve, reject) => {
    uni.saveFile({
      tempFilePath,
      success: ({ savedFilePath }) => resolve(savedFilePath),
      fail: () => reject(new Error('无法保存图片，请检查本机存储空间')),
    });
  });
}

function imageBytes(data: ArrayBuffer | ArrayBufferView | string, size: number): ArrayBuffer {
  // 微信文件接口可能从其他 JS 上下文返回 ArrayBuffer，不能用 instanceof 判定读取失败。
  let view: ArrayBufferView;
  try {
    if (typeof data === 'string') throw new TypeError();
    view = ArrayBuffer.isView(data) ? data : new DataView(data);
  } catch {
    throw new Error('无法读取本机图片数据');
  }
  if (!view.byteLength) throw new Error('本机图片为空或已损坏');
  if (view.byteLength > MAX_IMAGE_BYTES) throw new Error('本机图片超过 800 KB');
  if (view.byteLength !== size)
    throw new Error(`本机图片大小已变化（原 ${size} 字节，现 ${view.byteLength} 字节）`);
  if (data instanceof ArrayBuffer) return data;
  // 只复制视图覆盖的字节，确保 wx.request 收到当前上下文的独立 ArrayBuffer。
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice().buffer;
}

export async function readImage(filePath: string, size: number) {
  const { type } = await imageInfo(filePath);
  if (!type) throw new Error('无法识别本机图片格式');
  const data = await new Promise<ArrayBuffer | string>((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath,
      success: ({ data }) => resolve(data),
      fail: () => reject(new Error('无法读取本机图片')),
    });
  });
  const format = type.toLowerCase().replace(/^jpg$/, 'jpeg');
  return { bytes: imageBytes(data, size), contentType: 'image/' + format };
}

export function unlinkImage(filePath: string, afterUnlink?: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    function done() {
      try {
        afterUnlink?.();
        resolve();
      } catch (error) {
        reject(error);
      }
    }
    // persistImage 使用 saveFile 保存到微信缓存目录，清理时使用配套接口。
    wx.getFileSystemManager().removeSavedFile({
      filePath,
      success: done,
      fail: (error) => {
        if (
          error.errCode === 1300002 ||
          error.errCode === 1301100 ||
          /no such file|not exist|ENOENT|store directory is empty/i.test(error.errMsg)
        )
          done();
        else reject(new Error('本机图片清理失败'));
      },
    });
  });
}

const CLEANUP_KEY = 'sc_voice_image_cleanup_v1';

function checkedPaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string' && path))
    throw new Error('本机图片路径无法读取');
  return paths;
}

function pendingCleanup() {
  const saved = uni.getStorageSync(CLEANUP_KEY);
  return saved === undefined || saved === '' ? [] : checkedPaths(saved);
}

// 先登记再改草稿。进程在两次写入之间退出时，启动清理仍会检查原草稿。
export function rememberImageCleanup(paths: string[]): boolean {
  try {
    uni.setStorageSync(CLEANUP_KEY, [...new Set([...pendingCleanup(), ...paths])]);
    return true;
  } catch {
    return false;
  }
}

export function referencedImages(exclude?: string) {
  const referenced = new Set<string>();
  for (const key of uni.getStorageInfoSync().keys) {
    if (key.startsWith('sc_voice:')) {
      const draft = uni.getStorageSync(key);
      if (typeof draft?.text !== 'string') throw new Error('本机草稿无法读取');
      for (const path of checkedPaths(draft.imagePaths === undefined ? [] : draft.imagePaths))
        referenced.add(path);
    } else if (key === 'sc_voice_queue_v1' || key === 'sc_voice_queue_v2') {
      const queue = uni.getStorageSync(key);
      if (!Array.isArray(queue)) throw new Error('本机同步队列无法读取');
      for (const item of queue) {
        if (exclude && item?.key === exclude && key === 'sc_voice_queue_v2') continue;
        if (!Array.isArray(item?.images)) throw new Error('本机同步队列图片无法读取');
        for (const photo of item.images) {
          if (typeof photo?.path !== 'string' || !photo.path)
            throw new Error('本机图片路径无法读取');
          referenced.add(photo.path);
        }
      }
    }
  }
  return referenced;
}

function finishCleanup(path: string) {
  // 多张图片异步完成，不能用发起清理时的快照覆盖后来登记的路径。
  const remaining = pendingCleanup().filter((item) => item !== path);
  if (remaining.length) uni.setStorageSync(CLEANUP_KEY, remaining);
  else uni.removeStorageSync(CLEANUP_KEY);
}

export function cleanDraftImages(paths?: string[], onFailure?: () => void) {
  try {
    const pending = paths ?? pendingCleanup();
    if (!pending.length) return;
    const referenced = referencedImages();
    for (const path of new Set(pending)) {
      if (referenced.has(path)) continue;
      void unlinkImage(path, () => finishCleanup(path)).catch(() => onFailure?.());
    }
  } catch {
    // 任一分区读取失败都保留清理记录，启动时再试。
    onFailure?.();
  }
}
