import { computed, ref, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import type { Inspection, Memo } from '@/api/report';
import { validId } from '@/api/auth';
import { uploadPrivateImage } from '@/api/files';
import { useAppStore, useUserStore } from '@/stores';
import { RequestError } from '@/types/api';
import { http } from '@/utils/request';
import {
  cleanDraftImages,
  imageSize,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  readImage,
  rememberImageCleanup,
  unlinkImage,
  referencedImages,
} from './images';

const STORAGE_KEY = 'sc_voice_queue_v2';
const MAX_RECORDS = 20;
const MAX_BYTES = 30 * 1024 * 1024;
const STORE_SCOPE_DENIED = 20001;
const RECEIVER_UNAVAILABLE = 30003;
const INSPECTION_TRANSFERRED = 30004;

class StorePermissionLost extends Error {}

type Stream = 'A' | 'B';
interface Photo {
  path: string;
  size: number;
  key?: string;
  reserved?: string;
}
interface Entry {
  id: string;
  owner: string;
  membership: string;
  grant: string;
  role: string;
  operation: string;
  version: string;
  key: string;
  tenant: string;
  store: string;
  stream: Stream;
  text: string;
  images: Photo[];
  submitted: boolean;
  reportChoice?: string;
  needsReceiver?: boolean;
}

interface Confirmation {
  id: string;
  store_id: string;
  ai_status?: Inspection['ai_status'] | Memo['ai_status'];
  ai_batch_started_at?: string | null;
  created_at?: string;
}

function acceptedAt(result: Confirmation) {
  for (const value of [result.ai_batch_started_at, result.created_at]) {
    if (typeof value !== 'string') continue;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  return Date.now();
}

function totalBytes(items: Entry[]) {
  return items.reduce((sum, item) => sum + item.images.reduce((n, photo) => n + photo.size, 0), 0);
}

function business(stream: Stream) {
  return stream === 'A' ? 'MEMO' : 'INSPECTION';
}

// 让微信在首次落盘时就检查包含所有对象键的实际容量。
// 与服务端 createKey 一致，路径由租户、业务、8 位日期和 UUID 组成。
function reserveKeys(item: Entry): Entry {
  const length = [item.tenant, business(item.stream), '00000000', item.store].join('/').length;
  return {
    ...item,
    images: item.images.map((photo) =>
      photo.key ? photo : { ...photo, reserved: '0'.repeat(length) },
    ),
  };
}

function operation(stream: Stream) {
  return stream === 'A' ? 'memo.create' : 'inspection.create';
}

function partition(item: Entry) {
  return [item.tenant, item.owner, item.membership, item.role, item.grant, item.store].join(':');
}

// One atomic index across partitions preserves ordering and device-wide limits.
function rowKey(item: Entry) {
  return [partition(item), item.stream, item.operation, item.id].join(':');
}

function validEntry(item: Entry) {
  return (
    validId(item?.owner) &&
    validId(item.membership) &&
    validId(item.role) &&
    validId(item.grant) &&
    typeof item.version === 'string' &&
    /^[0-9]+$/.test(item.version) &&
    item.operation === operation(item.stream) &&
    item.key === rowKey(item) &&
    validId(item.tenant) &&
    validId(item.store) &&
    typeof item.id === 'string' &&
    !!item.id &&
    (item.stream === 'A' || item.stream === 'B') &&
    (item.needsReceiver === undefined ||
      (item.stream === 'A' &&
        validId(item.reportChoice) &&
        (item.needsReceiver === false || (item.needsReceiver === true && !item.submitted)))) &&
    (item.reportChoice === undefined ||
      (item.stream === 'A'
        ? validId(item.reportChoice)
        : item.reportChoice === 'ONSITE' || item.reportChoice === 'REMOTE')) &&
    typeof item.text === 'string' &&
    !!item.text.trim() &&
    typeof item.submitted === 'boolean' &&
    Array.isArray(item.images) &&
    item.images.length <= MAX_IMAGES &&
    item.images.every(
      (photo) =>
        typeof photo?.path === 'string' &&
        !!photo.path &&
        Number.isSafeInteger(photo.size) &&
        photo.size > 0 &&
        photo.size <= MAX_IMAGE_BYTES &&
        (photo.key === undefined ||
          (typeof photo.key === 'string' &&
            photo.key.startsWith(item.tenant + '/' + business(item.stream) + '/'))),
    )
  );
}

function draftKey(item: Entry) {
  return ['sc_voice', partition(item), item.stream, item.operation].join(':');
}

function isDraftTarget(kind: string, target: string[]) {
  if (kind === 'sc_voice') {
    const [stream, op] = target;
    return target.length === 2 && (stream === 'A' || stream === 'B') && op === operation(stream);
  }
  const [store, stream, op, task, ...deadline] = target;
  if (!validId(store) || stream !== 'A' || !validId(task)) return false;
  if (kind === 'sc_progress') return op === 'action.plan.progress' && !deadline.length;
  return (
    kind === 'sc_review' &&
    op === 'action.plan.review' &&
    Number.isFinite(Date.parse(deadline.join(':')))
  );
}

// 写队列和移除草稿之间进程被终止时，只清理由本条记录接管的那份草稿。
function detachDraft(item: Entry) {
  const key = draftKey(item);
  if (uni.getStorageSync(key)?.queuedAs === item.id) uni.removeStorageSync(key);
}

export const useVoiceQueue = defineStore('voiceQueue', () => {
  const user = useUserStore();
  const app = useAppStore();
  const rows = shallowRef<Entry[]>([]);
  const receipt = shallowRef<{
    scope: string;
    stream: Stream;
    id: string;
    clientId: string;
    store: string;
    acceptedAt: number;
    aiStatus?: Confirmation['ai_status'];
  }>();
  const storageError = ref('');
  const activeScope = ref('');
  const view = computed(() =>
    [user.draftScope, user.viewEpoch, user.partition, user.credentialGeneration].join('|'),
  );
  watch(
    view,
    () => {
      receipt.value = undefined;
    },
    { flush: 'sync' },
  );
  const problem = ref({ scope: '', message: '' });
  const mine = computed(() =>
    rows.value.filter(
      (item) => user.isLoggedIn && !user.switching && partition(item) === user.partition,
    ),
  );
  const otherView = computed(() =>
    rows.value.some(
      (item) =>
        !item.submitted &&
        user.isLoggedIn &&
        item.owner === user.profile?.userId &&
        item.tenant === user.tenantId &&
        item.membership === user.profile?.membershipId &&
        partition(item) !== user.partition,
    ),
  );

  // /me 仅返回当前角色的授权编号。这里只按键名提示，切回后仍须按原授权分区恢复。
  function otherDraftRoles(): string[] {
    const profile = user.profile;
    if (!user.isLoggedIn || user.switching || user.paused || !profile) return [];
    let keys: string[];
    try {
      keys = uni.getStorageInfoSync().keys;
    } catch {
      // 草稿索引暂不可用，不影响独立的队列同步。
      return [];
    }
    const roles = new Set<string>();
    for (const key of keys) {
      const [kind, tenant, owner, membership, role, grant, store, ...target] = key.split(':');
      if (
        tenant === user.tenantId &&
        owner === profile.userId &&
        membership === profile.membershipId &&
        role !== user.currentRole &&
        validId(grant) &&
        validId(store) &&
        isDraftTarget(kind, target)
      )
        roles.add(role);
    }
    return profile.roles.filter((role) => roles.has(role.id)).map((role) => role.name);
  }

  const pending = computed(() => mine.value.filter((item) => !item.submitted).length);
  const waiting = computed(() => mine.value.filter((item) => item.needsReceiver));
  const waitingCount = computed(() => waiting.value.length);
  const corrections = computed(() =>
    waiting.value.filter(permitted).map((item) => ({
      id: item.id,
      scope: view.value,
      store: item.store,
      storeName: user.stores.find((store) => store.storeId === item.store)?.storeName,
      text: item.text,
      imageCount: item.images.length,
    })),
  );
  const cleaning = computed(() => mine.value.some((item) => item.submitted));
  const syncing = computed(() => !!activeScope.value && activeScope.value === view.value);
  const warning = computed(
    () => storageError.value || (problem.value.scope === view.value ? problem.value.message : ''),
  );

  let legacyCount = 0,
    legacyBytes = 0;
  try {
    // Pre-RBAC rows have no verified membership or grant. Never rebind them.
    const old = uni.getStorageSync('sc_voice_queue_v1');
    if (old) {
      if (
        !Array.isArray(old) ||
        old.some(
          (row) =>
            !Array.isArray(row?.images) ||
            row.images.some((p: Photo) => !Number.isSafeInteger(p?.size) || p.size < 1),
        )
      )
        throw new Error();
      legacyCount = old.length;
      legacyBytes = totalBytes(old);
    }
    const saved = uni.getStorageSync(STORAGE_KEY) ?? '';
    if (saved !== '') {
      if (
        !Array.isArray(saved) ||
        !saved.every(validEntry) ||
        saved.length + legacyCount > MAX_RECORDS ||
        new Set(saved.map((item) => item.key)).size !== saved.length ||
        totalBytes(saved) + legacyBytes > MAX_BYTES
      )
        throw new Error();
      for (const item of saved) detachDraft(item);
      rows.value = saved;
    }
  } catch {
    storageError.value = '本机同步队列无法读取，请保留数据并检查存储';
  }

  function commit(next: Entry[]) {
    try {
      uni.setStorageSync(STORAGE_KEY, next.map(reserveKeys));
    } catch {
      throw new Error('同步队列保存失败，请检查本机存储空间');
    }
    rows.value = next;
  }

  function permitted(item: Entry) {
    return (
      user.stores.some((store) => store.storeId === item.store) &&
      partition(item) === user.partition &&
      user.can(item.operation) &&
      (item.stream !== 'A' || !item.reportChoice || user.can('memo.handover.assign'))
    );
  }

  function checkInput(text: string, paths: string[]) {
    if (storageError.value) throw new Error(storageError.value);
    if (!text.trim()) throw new Error('请先录入文字');
    if (paths.length > MAX_IMAGES || new Set(paths).size !== paths.length)
      throw new Error('图片数量超限或重复');
  }

  function checkedEntry(
    stream: Stream,
    text: string,
    images: Photo[],
    current: () => boolean,
    reportChoice: string,
    scope = view.value,
    store = user.currentStoreId,
  ) {
    if (storageError.value) throw new Error(storageError.value);
    user.checkScope(user.draftScope);
    const profile = user.profile;
    if (
      view.value !== scope ||
      !profile?.grantId ||
      !user.currentRole ||
      !current() ||
      !user.isLoggedIn ||
      store !== user.currentStoreId ||
      !user.canDraft(operation(stream))
    )
      throw new Error('录入视角已变更，请核对草稿');
    const item: Entry = {
      id:
        'mp-' +
        Date.now().toString(36) +
        '-' +
        Math.random().toString(36).slice(2) +
        Math.random().toString(36).slice(2),
      owner: profile.userId,
      membership: profile.membershipId,
      role: user.currentRole,
      grant: profile.grantId,
      version: profile.contextVersion,
      operation: operation(stream),
      key: '',
      tenant: user.tenantId,
      store,
      stream,
      text,
      images,
      submitted: false,
      ...(reportChoice ? { reportChoice } : {}),
      // 预留待处理标志所需空间，避免首次提交后才发现队列单键超限。
      ...(stream === 'A' && reportChoice ? { needsReceiver: false } : {}),
    };
    item.key = rowKey(item);
    if (
      !validEntry(item) ||
      partition(item) !== user.partition ||
      !user.stores.some((s) => s.storeId === store) ||
      (stream === 'A' && reportChoice && !user.canDraft('memo.handover.assign'))
    )
      throw new Error('请核对门店权限和图片大小');
    const next = [...rows.value, item];
    if (next.length + legacyCount > MAX_RECORDS)
      throw new Error('本机队列已满 20 条，请同步后再试');
    if (totalBytes(next) + legacyBytes > MAX_BYTES) throw new Error('队列图片合计不能超过 30 MB');
    return { item, next };
  }

  // 点击时只读预检，不写队列。无法同步核实图片时跳过订阅，仍由 enqueue 核实并提示。
  function canEnqueueMemo(text: string, paths: string[], current: () => boolean, choice: string) {
    try {
      checkInput(text, paths);
      const images = paths.map((path) => {
        const stat = wx.getFileSystemManager().statSync(path);
        if (Array.isArray(stat)) throw new Error('本机图片不可用，请重新选择');
        return { path, size: stat.size };
      });
      checkedEntry('A', text, images, current, choice);
      return true;
    } catch {
      return false;
    }
  }

  async function enqueue(
    stream: Stream,
    text: string,
    paths: string[],
    current: () => boolean,
    reportChoice = '',
  ) {
    checkInput(text, paths);
    const scope = view.value;
    const store = user.currentStoreId;
    const images = await Promise.all(
      paths.map(async (path) => ({ path, size: await imageSize(path) })),
    );
    const { item, next } = checkedEntry(stream, text, images, current, reportChoice, scope, store);
    // 首次联网请求前落盘。写失败时，草稿仍可独立恢复。
    try {
      uni.setStorageSync(draftKey(item), {
        text,
        imagePaths: paths,
        savedAt: Date.now(),
        queuedAs: item.id,
        ...(reportChoice ? { reportChoice } : {}),
      });
    } catch {
      throw new Error('草稿保存失败，请检查存储空间');
    }
    commit(next);
    try {
      detachDraft(item);
    } catch {
      storageError.value = '已入队，草稿清理失败，请重启小程序';
    }
    return item.id;
  }

  function replace(item: Entry) {
    commit(rows.value.map((row) => (row.key === item.key ? item : row)));
  }

  function checkView(scope: string) {
    if (scope !== view.value) throw new Error('登录或视角已变更');
    user.checkScope(user.draftScope);
    user.checkView(user.viewEpoch);
  }
  function check(item: Entry, scope: string) {
    checkView(scope);
    if (!app.isConnected) throw new Error('网络已断开，恢复后将继续同步');
    if (!mine.value.includes(item)) throw new Error('同步记录已变更，请重新核对');
    if (!permitted(item)) throw new StorePermissionLost();
  }

  async function submit(item: Entry, scope: string) {
    check(item, scope);
    const keys: string[] = [];
    for (const photo of item.images) {
      let key = photo.key;
      if (!key) {
        const { bytes, contentType } = await readImage(photo.path, photo.size);
        check(item, scope);
        key = await uploadPrivateImage(business(item.stream), contentType, bytes, {
          store_id: item.store,
          operation: item.operation,
          resource_id: null,
        });
        checkView(scope);
        if (!mine.value.includes(item) || !permitted(item)) throw new StorePermissionLost();
        // 必须先持久化已成功上传的键。重放时原图顺序和对象键都参与幂等比较。
        item = {
          ...item,
          images: item.images.map((p) => (p === photo ? { path: p.path, size: p.size, key } : p)),
        };
        replace(item);
        check(item, scope);
      }
      keys.push(key);
    }
    check(item, scope);
    const common = { client_msg_id: item.id, store_id: item.store, image_urls: keys };
    const memo = item.stream === 'A';
    type Receipt = { receipt_only: true; committed: true; ids: string[] };
    let result: Confirmation | Receipt;
    try {
      result = await http.post<Confirmation | Receipt>(
        memo ? '/memos' : '/inspections',
        memo
          ? {
              ...common,
              content_text: item.text,
              ...(item.reportChoice ? { handover_target_membership_id: item.reportChoice } : {}),
            }
          : { ...common, raw_text: item.text, inspect_mode: item.reportChoice ?? null },
        { silentError: true },
      );
    } catch (error) {
      checkView(scope);
      if (!mine.value.includes(item) || !permitted(item)) throw new StorePermissionLost();
      // 只解释业务提交本身的明确响应，上传、鉴权或超时失败不改变原始输入。
      if (!(error instanceof RequestError)) throw error;
      if (
        memo &&
        item.reportChoice &&
        error.statusCode === 400 &&
        error.code === RECEIVER_UNAVAILABLE
      ) {
        replace({ ...item, needsReceiver: true });
        return;
      }
      if (!memo && error.statusCode === 409 && error.code === INSPECTION_TRANSFERRED) {
        // 已受理但不再有详情权限，只进入本机清理，不触发进度追踪。
        const confirmed = { ...item, submitted: true };
        replace(confirmed);
        uni.showToast({ title: '巡查已移交', icon: 'none' });
        return confirmed;
      }
      throw error;
    }
    checkView(scope);
    if (!mine.value.includes(item) || !permitted(item)) throw new StorePermissionLost();
    if (result && 'receipt_only' in result) {
      if (
        result.receipt_only !== true ||
        result.committed !== true ||
        !Array.isArray(result.ids) ||
        result.ids.length !== 1 ||
        !validId(result.ids[0])
      )
        throw new Error('提交回执无效，记录已保留');
      const confirmed = { ...item, submitted: true };
      replace(confirmed);
      uni.showToast({ title: '已提交', icon: 'none' });
      return confirmed;
    }
    if (!validId(result?.id) || result.store_id !== item.store)
      throw new Error('未收到原门店的提交确认，记录已保留');
    const confirmed = { ...item, submitted: true };
    replace(confirmed);
    receipt.value = {
      scope: partition(item),
      stream: item.stream,
      id: result.id,
      clientId: item.id,
      store: item.store,
      acceptedAt: acceptedAt(result),
      aiStatus: result.ai_status,
    };
    return confirmed;
  }

  async function drain(scope: string) {
    if (!mine.value.length || storageError.value || !app.isConnected) return;
    activeScope.value = scope;
    problem.value = { scope, message: '' };
    try {
      const original = user.partition,
        login = user.draftScope,
        epoch = user.viewEpoch;
      await user.reloadProfile();
      user.checkScope(login);
      user.checkView(epoch);
      if (original !== user.partition) return;
      // A token rotation during /me precedes any business request.
      scope = view.value;
      activeScope.value = scope;
      checkView(scope);
      const attempted = new Set<string>();
      // 发送在途时可能有新记录入队。若草稿交接失败，重启前必须保留对应行。
      while (app.isConnected && !storageError.value) {
        checkView(scope);
        const first = mine.value.find((row) => !row.needsReceiver && !attempted.has(row.id));
        if (!first) break;
        attempted.add(first.id);
        let item = first;
        if (!item.submitted) {
          try {
            const confirmed = await submit(first, scope);
            if (!confirmed) continue;
            item = confirmed;
          } catch (error) {
            checkView(scope);
            // 只跳过明确失权的这一条，原文、图片、门店和幂等键原样保留。
            // 普通 403、超时或结果不明仍须暂停本分区。
            const denied =
              error instanceof RequestError &&
              error.statusCode === 403 &&
              error.code === STORE_SCOPE_DENIED;
            if (!(error instanceof StorePermissionLost) && !denied) throw error;
            problem.value = {
              scope,
              message: '部分记录缺少原门店权限，已保留在本机，权限恢复后可同步',
            };
            continue;
          }
        }
        // 先存确认，再清理。异常重启时仅重做 unlink，不重复发业务请求。
        try {
          for (const photo of item.images) {
            checkView(scope);
            if (!referencedImages(item.key).has(photo.path)) await unlinkImage(photo.path);
          }
          checkView(scope);
        } catch {
          problem.value = { scope, message: '已提交，部分本机图片清理失败，下次同步时重试' };
          continue;
        }
        commit(rows.value.filter((row) => row.key !== item.key));
      }
    } catch (error) {
      let message = error instanceof Error ? error.message : '同步失败，记录已保留';
      if (error instanceof RequestError) {
        if (error.statusCode === 409) message = '提交内容冲突，已保留原记录，请联系管理员';
        else if (error.statusCode === 403) message = '门店权限不足，已暂停同步';
        else if (error.statusCode === 0) message = '网络异常或超时，记录待同步';
        else message = '服务暂未确认，记录已保留';
      }
      problem.value = { scope, message };
    } finally {
      activeScope.value = '';
    }
  }

  let running: Promise<void> | undefined;
  let requested = false;
  function sync(resumed = false): Promise<void> {
    if (running) {
      // 普通并发触发共享本轮。仅在网络或会话恢复时补一次被打断的同步。
      if (resumed) requested = true;
      return running;
    }
    running = Promise.resolve().then(async () => {
      try {
        do {
          requested = false;
          await drain(view.value);
        } while (requested);
      } finally {
        running = undefined;
      }
    });
    return running;
  }

  function isPending(id: string) {
    return mine.value.some((item) => item.id === id && !item.submitted);
  }

  function correction(id: string, scope: string) {
    checkView(scope);
    if (storageError.value) throw new Error(storageError.value);
    if (running) throw new Error('同步中，请稍后重试');
    const item = waiting.value.find((row) => row.id === id);
    if (!item || !permitted(item)) throw new Error('记录或门店权限已变更，请重新核对');
    return item;
  }

  function resend(id: string, scope: string, receiver: string) {
    const item = correction(id, scope);
    if (!validId(receiver)) throw new Error('请重新选择接收人');
    if (!app.isConnected) throw new Error('请联网后重新选择接收人');
    // 只在用户确认后改写指定人。即使随后超时，也只能按这次选择原样重放。
    replace({ ...item, needsReceiver: false, reportChoice: receiver });
    return sync();
  }

  function discard(id: string, scope: string) {
    const item = correction(id, scope);
    const paths = item.images.map((image) => image.path);
    if (paths.length && !rememberImageCleanup(paths))
      throw new Error('图片清理记录保存失败，原记录已保留');
    commit(rows.value.filter((row) => row.key !== item.key));
    cleanDraftImages(paths, () => {
      problem.value = { scope, message: '记录已舍弃，部分本机图片将在重启后清理' };
    });
  }

  return {
    otherView,
    otherDraftRoles,
    receipt,
    pending,
    waitingCount,
    corrections,
    cleaning,
    syncing,
    warning,
    storageError,
    canEnqueueMemo,
    enqueue,
    sync,
    isPending,
    resend,
    discard,
  };
});
