// Reply formats shared by the public, school and admin project routes.
export const money = (value) => Number(value || 0) / 100;

export const daysLeft = (date) => date ? Math.max(0, Math.ceil((new Date(`${date}T23:59:59Z`) - Date.now()) / 86400000)) : null;

// `cost` is the agreed name for the price of one item; `unitCost` is the same
// number under its older name. The line total is quantity × cost.
export const budgetLine = (row) => ({
  ...(row.id ? { id: row.id } : {}),
  item: row.item,
  quantity: Number(row.quantity),
  cost: money(row.unit_cost),
  unitCost: money(row.unit_cost),
  lineTotal: money(Number(row.quantity) * Number(row.unit_cost)),
});

// Emails the school sent that didn't fail: these make a pledge "emailed".
export const sentStatuses = ['sent', 'delivered', 'opened'];
