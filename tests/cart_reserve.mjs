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
const { createTradeActions, refreshSavedPrices } = await import("data:text/javascript;base64," + tradeCode.toString("base64"));
const { consumeCollectionEntry } = await import("data:text/javascript;base64," + code.toString("base64"));
globalThis.confirm = () => true;
const shop = {id: 1, cp: 10000};
const goods = {id: 7, name:"Mint", stock:5, price_gold:1, price_silver:2, price_copper:3};
const row = { ...goods, trader_id:1, item_id:7, quantity:2 };
const local = {cart:[{...row}], reserved:[{...row}], inventory:[], guestMoneyCp:100000};
const trade = createTradeActions({
  state:local, safeNumber:Number, getTraderById:()=>shop, getTraderItem:(_,id)=>id===7 ? goods : {...goods,id:8,stock:0},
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

item.stock=0;
actions.addToCart(1,7,1);
assert.deepEqual(state.cart.map(i=>i.trader_id),[2]);
item.stock=5;
actions.addToCart(1,7,5);
item.stock=2;
actions.reduceCartToStock(7,1);
assert.deepEqual(state.cart.map(i=>i.quantity),[5,2]);
item.stock=8;
actions.reduceCartToStock(7,1);
assert.equal(state.cart[1].quantity,2);

const missing = {trader_id:1,item_id:8,quantity:3,name:"Basil"};
local.cart.push(missing,{...row});
let partial;
try {
  console.error=noop;
  partial=await trade.checkoutCart();
} finally { console.error=originalError; }
assert.equal(partial.purchased,1);
assert.equal(partial.failed,1);
assert.match(partial.errors[0],/Basil/);
assert.deepEqual(local.cart,[missing]);
assert.deepEqual(balances(),[54087,20406,1,4]);
assert.equal(local.reserved[0].quantity,1);
console.log("Stock changes, zero stock and partial checkout passed");

// A rejected server line must not cancel the next purchase or consume a reservation.
const remote = {token:"test",cart:[missing,{...row}],reserved:[{...row}]};
const calls=[],refreshes=[];
const serverTrade = createTradeActions({
  state:remote, safeNumber:Number, getCartTotalUnits:()=>5, setBusy:noop,
  getTraderById:()=>shop,getTraderItem:()=>goods,getTraderMoneyCp:()=>0,
  moneyPartsToCp:()=>10203, formatMoneyCp:String, getCurrentMoneyLabel:()=>"", setTraderMoneyCp:noop,
  apiBuyItem:async(id,traderId,qty)=>{
    calls.push([id,traderId,qty]);
    if(id===8) throw new Error("Нет в наличии");
    return {status:"ok"};
  },
  refreshTraderById:async id=>refreshes.push(id),
  getTraderMoneyFromTradePayload:()=>null,updateUserMoneyFromPayload:noop,
  patchTraderFromTradePayload:noop,loadInventoryFromServer:noop,consumeCollectionEntry,
  syncGlobalStateBridges:noop, renderAllLocalState:noop, rerenderTraders:noop,
  syncOpenTraderModalIfVisible:noop,showToast:noop
});
try {
  console.error=noop;
  partial=await serverTrade.checkoutCart();
} finally { console.error=originalError; }
assert.deepEqual(calls,[[8,1,3],[7,1,2]]);
assert.deepEqual(refreshes,[1,1]);
assert.equal(partial.purchased,1);
assert.deepEqual(partial.errors,["Basil: Нет в наличии"]);
assert.deepEqual(remote.cart,[missing]);
assert.deepEqual(remote.reserved,[row]);
console.log("Authenticated checkout with simulated partial refusal passed");

const saved = {cart:[{...row,price_label:"old"}],reserved:[{...row,buy_price_label:"old"}]};
refreshSavedPrices(saved,()=>({...goods,buy_price_gold:0,buy_price_silver:90,buy_price_copper:5}));
for (const entry of [...saved.cart,...saved.reserved]) {
  assert.deepEqual([entry.price_gold,entry.price_silver,entry.price_copper],[0,90,5]);
  assert.equal(entry.buy_price_label,"");
  assert.equal(entry.quantity,2);
}
console.log("Repriced saved cart and reserve in copper");
