// Error codes from PROTOCOL.md → Chinese copy shown to the employee.

const MESSAGES: Record<string, string> = {
  DEVICE_OFFLINE: '你的 Mac 离线了。请确认 Mac 开机联网、连接器在运行，再发一次。',
  RUNTIME_BUSY: '同时运行的任务已满，稍等一会儿再发。',
  CAPACITY_UNAVAILABLE: '服务器内存暂时不够，稍等一会儿再发。',
  AUTH_UNAVAILABLE: '公司的 Claude 登录暂时不可用，请联系管理员。',
  AUTH_EXPIRED: '这轮对话的登录凭据已失效。请在当前对话继续；若仍失败，请联系管理员。',
  SERVER_RESTARTED: '服务重启，这次任务中断了。可以点「继续」接着做。',
  INVALID_REQUEST: '请求格式不对，请刷新页面再试。',
};

export function errorText(code: string | undefined, message?: string, maxUploadBytes?: number): string {
  if (code === 'RUN_FAILED') return `任务出错了：${message || '未知错误'}`;
  if (code === 'UPLOAD_TOO_LARGE') {
    const mb = maxUploadBytes ? Math.floor(maxUploadBytes / (1024 * 1024)) : 0;
    return mb ? `文件太大（上限 ${mb} MB）。` : message || '文件太大。';
  }
  if (code && MESSAGES[code]) return MESSAGES[code];
  if (message && /[一-龥]/.test(message)) return message;
  return message ? `出错了：${message}` : '出错了，请稍后再试。';
}

export function outcomeText(outcome: string, error?: { code: string; message: string }): string {
  if (error) return errorText(error.code, error.message);
  if (outcome === 'interrupted') return '任务中断了。可以点「继续」接着做。';
  if (outcome === 'error') return '任务出错了。可以点「继续」接着做。';
  return '';
}
