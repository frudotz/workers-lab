// Block obvious student identifiers and grades before any free text is stored.
export function hasStudentData(text: string) {
  const normalized = text.normalize('NFKC').toLowerCase();
  return /\p{Nd}{7,}/u.test(normalized)
    || /(?:öğrenci|ogrenci|student)[\s_-]*(?:numarası|numarasi|no\.?|id|number|#)\s*[:=#-]?\s*\p{Nd}/u.test(normalized)
    || /(?:^|[^\p{L}])(?:notu?|grade|score|puan[ıi]?)\s*[:=]?\s*\p{Nd}|(?:^|[^\p{L}])(?:notu?|grade)\s*[:=]\s*(?:[a-df][+-]?|aa|ba|bb|cb|cc|dc|dd|fd|ff)\b|\p{Nd}+\s*\/\s*100\b/u.test(normalized);
}
