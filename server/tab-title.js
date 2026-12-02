// タブ名（session.name）の定期更新で、次に付ける名前を決める。
// - `/rename` の名前があれば常にそれ（人が付け直した名前なので、ダイアログで付けた名前より新しい）
// - 新規作成ダイアログで人が付けた名前（userNamed）はそのまま
// - それ以外（`tmux: …` `閲覧: …` や、開いた時点のタイトル）は JSONL の最新のタイトルに合わせる
// titles が null（JSONL が読めない）か、タイトルがまだ無ければ今の名前のまま
export function nextTabName({ name, userNamed }, titles) {
  if (!titles) return name;
  if (titles.customTitle) return titles.customTitle;
  if (userNamed) return name;
  return titles.title || name;
}
