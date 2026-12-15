const studentNumber = /(?:^|[^\p{L}\p{Nd}])(?:öğrenci|ogrenci|student)(?:[\s_-]+(?:numarası|numarasi|numara|no\.?|id|number))?\s*[:=#-]?\s*\p{Nd}{8,12}(?!\p{Nd})/u;
const numericGrade = /(?:^|[^\p{L}\p{Nd}])(?:notu?|grade|score|puan[ıi]?)\s*[:=]\s*[+-]?\p{Nd}/u;
const letterGrade = /(?:^|[^\p{L}\p{Nd}])(?:notu?|grade)\s*[:=]\s*(?:[a-df][+-]?|aa|ba|bb|cb|cc|dc|dd|fd|ff)(?=\s*(?:$|[,;.!?]))/u;

export function hasStudentData(text: string) {
  const normalized = text.normalize('NFKC').toLowerCase().replaceAll('i\u0307', 'i');
  return studentNumber.test(normalized) || numericGrade.test(normalized) || letterGrade.test(normalized);
}
