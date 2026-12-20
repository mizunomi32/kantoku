/** API のエラーはすべてこの形で返す */
export interface ApiError {
  error: {
    /** 機械向けの短い識別子 (例: run_not_found) */
    code: string;
    /** 人向けの説明 */
    message: string;
  };
}

export function apiError(code: string, message: string): ApiError {
  return { error: { code, message } };
}
