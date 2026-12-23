/** repo の中のファイルなら、repo からの相対パスにする */
export const relativePath = (file: string, repo: string | undefined): string =>
  repo && file.startsWith(`${repo}/`) ? file.slice(repo.length + 1) : file;
