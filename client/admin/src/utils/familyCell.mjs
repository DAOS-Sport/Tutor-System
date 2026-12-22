// 家長清單「家庭」欄要顯示的內容；null＝沒有家庭。
export function familyCell(family) {
  if (!family) return null;
  if (family.managed_elsewhere) return { title: '由其他場館管理', owner: false, rebind: false };
  return {
    title: `${family.owner_name || '—'}的家庭・${family.size} 人`,
    owner: family.role === 'owner',
    rebind: !family.line_bound,
  };
}
