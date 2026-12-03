function teachingItems(coach) {
  return !coach.is_placeholder && Array.isArray(coach.teaching_items)
    ? coach.teaching_items
    : [];
}

export function getTeachingItemOptions(coaches) {
  return [...new Set(coaches.flatMap(teachingItems).filter(Boolean))];
}

function normalizeName(value) {
  return String(value || '').replace(/\s+/g, '').toLocaleLowerCase('zh-TW');
}

export function filterCoaches(coaches, { level = 'all', item = '', name = '' } = {}) {
  const query = normalizeName(name);
  return coaches.filter((coach) => {
    // Ragic 倍率是分類唯一真相：倍率不等於 1 即為資深教練。
    const multiplier = Number(coach.multiplier ?? coach.pricing_multiplier ?? 1);
    const senior = Number.isFinite(multiplier) && multiplier !== 1;
    if (level === 'senior' && !senior) return false;
    if (level === 'regular' && senior) return false;
    if (item && !teachingItems(coach).includes(item)) return false;
    return !query || normalizeName(coach.name).includes(query);
  });
}
