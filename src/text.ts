export function safeText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '');
}

export function hasVisibleText(value: string): boolean {
  return /[^\s\p{Default_Ignorable_Code_Point}]/u.test(safeText(value));
}
