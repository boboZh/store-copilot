// Generate once per independent form submission, never per HTTP attempt.
export function submissionId(): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.getRandomValues({
      length: 16,
      success({ randomValues }) {
        const bytes = new Uint8Array(randomValues);
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        resolve(
          [
            hex.slice(0, 8),
            hex.slice(8, 12),
            hex.slice(12, 16),
            hex.slice(16, 20),
            hex.slice(20),
          ].join('-'),
        );
      },
      fail: () => reject(new Error('提交标识生成失败，请重试')),
    });
  });
}
