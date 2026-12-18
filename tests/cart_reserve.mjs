import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const code = await readFile(new URL("../frontend/js/modules/inventoryActions.js", import.meta.url));
const { createInventoryActions } = await import("data:text/javascript;base64," + code.toString("base64"));
const item = { id: 7, name: "Test", stock: 5 };
const state = { cart: [1,2].map(trader_id => ({...item, trader_id, quantity:5})), reserved:[] };
const noop = () => {};
let present = true;
const actions = createInventoryActions({
  state, safeNumber:Number, getTraderItem:()=>present ? item : null,
  normalizeCollectionItem:(trader_id,row,quantity)=>({...row,trader_id,quantity}),
  showToast:noop, renderAllLocalState:noop, renderCart:noop, syncGlobalStateBridges:noop
});
const transfer = qty => actions.reserveItem(7,1,qty,{fromCart:true});
assert.equal(transfer(2),true);
assert.deepEqual(state.cart.map(i=>i.quantity),[3,5]);
assert.equal(state.reserved[0].quantity,2);
assert.equal(transfer(4),false);
assert.equal(transfer(1.5),false);
present=false;
assert.equal(transfer(1),false);
assert.equal(state.cart[0].quantity,3);
present=true;
assert.equal(transfer(3),true);
assert.deepEqual(state.cart.map(i=>i.trader_id),[2]);
assert.equal(state.reserved[0].quantity,5);
assert.equal(actions.reserveItem(7,1,1),false);
actions.unreserveItem(7,1);
assert.deepEqual(state.reserved,[]);
console.log("Cart transfer, limits, missing trader item, isolation and release passed");

const tradeCode = await readFile(new URL("../frontend/js/modules/tradeActions.js", import.meta.url));
const { createTradeActions } = await import("data:text/javascript;base64," + tradeCode.toString("base64"));
const { consumeCollectionEntry } = await import("data:text/javascript;base64," + code.toString("base64"));
globalThis.confirm = () => true;
const shop = {id: 1, cp: 10000};
const goods = {id: 7, name:"Mint", stock:5, price_gold:1, price_silver:2, price_copper:3};
const row = { trader_id:1, item_id:7, quantity:2 };
const local = {cart:[{...row}], reserved:[{...row}], inventory:[], guestMoneyCp:100000};
const trade = createTradeActions({
  state:local, safeNumber:Number, getTraderById:()=>shop, getTraderItem:()=>goods,
  getCurrentMoneyLabel:()=>String(local.guestMoneyCp), getCurrentMoneyCp:()=>local.guestMoneyCp, getTraderMoneyCp:t=>t.cp,
  setTraderMoneyCp:(t,cp)=>{t.cp=cp;}, getCartTotalUnits:()=>2,
  moneyPartsToCp:(g,s,c)=>g*10000+s*100+c, formatMoneyCp:String,
  getSellTotalCp:(_,qty)=>qty*5102, normalizeInventoryItem:x=>x,
  findInventoryIndexByItemId:rows=>rows.findIndex(x=>x.id===7),
  findInventoryItemById:rows=>rows[0], consumeCollectionEntry,
  ensureGuestSellPrices:noop, persistGuestMoney:noop, logTradeSnapshot:noop,
  syncGlobalStateBridges:noop, setBusy:noop, renderAllLocalState:noop,
  rerenderTraders:noop, syncOpenTraderModalIfVisible:noop, showToast:noop
});
assert.equal((await trade.checkoutCart()).success,true);
const balances = () => [local.guestMoneyCp,shop.cp,goods.stock,local.inventory[0]?.quantity];
assert.deepEqual(balances(),[79594,30406,3,2]);
assert.deepEqual(local.cart,[]);
assert.equal(local.reserved[0].quantity,2);
await trade.buyItem(1,7,1,{source:"reserved"});
assert.equal(local.reserved[0].quantity,1);
await trade.sellItem(7,1,{traderId:1});
assert.deepEqual(balances(),[74493,35507,3,2]);
shop.cp=0;
const originalError = console.error;
try {
  console.error=noop;
  await assert.rejects(trade.sellItem(7,1,{traderId:1}),/недостаточно золота/);
} finally { console.error=originalError; }
assert.deepEqual(balances(),[74493,0,3,2]);
console.log("Guest checkout, separate reserve purchase and resale passed");
