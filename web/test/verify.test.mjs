import test from "node:test";
import assert from "node:assert/strict";
import { analyse } from "../engine.js";
import { gaps, verifyFigure, verifyPage } from "../verify.js";
import { checkScan } from "../format.js";

const rect = (x, y, w, h=48) => [[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
const inline = (text,i,alt) => ({text, alt, score:0.97, quad:rect(100,300+80*i,450)});

test("a wider reading of a price joined to the item is checked", () => {
  const e = analyse([inline("Soap (1) - 1.00",0,"Soap (1) - 7.00")],800,1100).entries[0];
  assert.equal(e.status,"check");
  assert.equal(e.amount,1);
  assert.ok(e.reasons.some(s => s.includes("7.00")));
});

test("a possible quantity in letters needs a neighbouring bulk sale and review", () => {
  const ambiguous = inline("Drinks iso- 200",0);
  const alone = analyse([ambiguous],800,1100).entries[0];
  assert.equal(alone.qty,1);
  const pair = analyse([ambiguous,inline("Bottles (60)-480",1)],800,1100);
  assert.equal(pair.entries[0].qty,50);
  assert.equal(pair.entries[0].status,"check");
  assert.equal(pair.entries[0].amount,200);
  assert.ok(pair.entries[0].alternatives.some(a => a.amount === 2));
});

function sale(row, amount=3) {
  const y = row*60;
  return {id:"c1r"+row,column:1,row,item:"Soap",qty:1,amount,raw_amount:amount+".00",
    bbox:[50,y,480,y+48],spot:rect(370,y,110),alternatives:[],status:"ok",reasons:[],confidence:0.99};
}
function page() {
  const entries = [1,2,3,6,7,8,9].map((n,i) => ({...sale(n),row:i+1,id:"c1r"+(i+1)}));
  return {entries,stats:{},total:21};
}

test("find internal gaps only within regular columns, avoiding special rows", () => {
  const {entries} = page();
  assert.equal(gaps(entries).length,2);
  assert.equal(gaps(entries.map(e => e.row > 3 ? {...e,column:2} : e)).length,0);
  assert.equal(gaps(entries.map(e => e.row > 3 ? {...e,row:e.row+1} : e)).length,0);
  assert.equal(gaps(Array.from({length:9},(_,i)=>sale(i+1))).length,0);
});

test("two missing rows retain order, mismatched figures stay out of the total",async () => {
  const result = page();
  const ocr = {
    hasAmountReader:true,
    readDetails:async () => [["Toffee (1)",0.92],["0.50",0.95],["Bath soap",0.95],["5.00",0.95]],
    readAmounts:async () => [["0.50",0.95],["0.50",0.94],["15.00",0.93],["15.00",0.95]],
  };
  await verifyPage(ocr,{},result,new Map());
  assert.equal(result.entries.length,9);
  assert.equal(new Set(result.entries.map(e=>e.id)).size,9);
  assert.deepEqual(result.entries.slice(3,5).map(e=>[e.amount,e.status]), [[0.5,"check"],[null,"check"]]);
  assert.equal(result.total,21.5);
  assert.equal(checkScan({result}).result.total,21.5);
  assert.equal(result.stats.to_check,2);
});

test("ambiguous and high-value gap readings require confirmation",async () => {
  const result = page();
  await verifyPage({
    hasAmountReader:true,
    readDetails:async () => [["Soap",0.97],["5.00",1],["Bag",0.95],["80.00",1]],
    readAmounts:async () => [["15.00",0.95],["5.00",0.99],["80.00",1],["80.00",1]],
  },{},result,new Map());
  assert.deepEqual(result.entries.slice(3,5).map(e => e.amount),[null,null]);
  assert.deepEqual(result.entries[3].alternatives.map(a => a.amount),[5,15]);
  assert.equal(result.total,21);
});

test("blank lines and totals never turn into invented sales", async () => {
  const result = page();
  await verifyPage({readDetails:async () => [["",0],["4.00",1],["Total",1],["8.00",1]]},{},result,new Map());
  assert.equal(result.entries.length,7);
  assert.equal(result.total,21);
});

test("keep an explicit price, even half cedis, when detail checks disagree", () => {
  for (const amount of [1,1.5,0.5]) {
    const e = {...sale(1), amount, raw_amount:amount.toFixed(2)};
    verifyFigure(e,["7.00",0.99],["7.00",0.97],["7.00",0.96]);
    assert.equal(e.amount,amount);
    assert.equal(e.status,"check");
    assert.ok(e.alternatives.some(a => a.amount === 7));
  }
});

test("fix clipped zeros only with supporting close-ups and always keep the original choice", () => {
  for (const [raw,qty,old,digit,detail,expected] of [
    ["20",50,20,"23","200",200], ["300",1,3,"30.00","3000",30], ["4100",1,41,"4.00","400",4],
  ]) {
    const e = {...sale(1,old),qty,raw_amount:raw};
    verifyFigure(e,[digit,0.98],[detail,0.97],[detail,0.96]);
    assert.equal(e.amount,expected);
    assert.equal(e.status,"check");
    assert.ok(e.alternatives.some(a => a.amount === old));
  }
});

test("unusually expensive items prompt review without dividing every price", async () => {
  const result = {entries:Array.from({length:15},(_,i)=>sale(i+1,i===9 ? 41 : 4)),stats:{}};
  await verifyPage({}, {},result,new Map());
  assert.equal(result.stats.to_check,1);
  assert.equal(result.entries[9].amount,41);
  assert.equal(result.entries[9].alternatives[0].amount,4);
});
