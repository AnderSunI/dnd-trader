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
