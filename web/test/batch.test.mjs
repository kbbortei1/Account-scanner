import test from "node:test";
import assert from "node:assert/strict";
import { photoSummary, PhotoBatch, cashBalance, dayCSV } from "../format.js";

const photo = name => ({name, size:5000, lastModified:100});
test("mix gallery and camera for one day with a skipped image", () => {
  const batch = new PhotoBatch([photo("a"), photo("b")]);
  batch.append([photo("camera"), photo("d")]);
  assert.equal(batch.remaining, 3);
  assert.equal(batch.current.name,"a");
  assert.equal(batch.advance("2026-12-21").name,"b");
  assert.equal(batch.advance().name, "camera");
  assert.equal(batch.saved, 1);
  const result = {date:{source:"photo",value:"2026-12-22"},warnings:[{code:"no_date"}]};
  batch.applyDate(result);
  assert.equal(result.date.value,"2026-12-21");
  assert.deepEqual(result.warnings,[]);
  assert.equal(batch.advance(result.date.value).name,"d");
  assert.equal(batch.advance(result.date.value),undefined);
  assert.equal(batch.saved,3);
});
test("keep conflicting written dates visible and warn about repeated files", () => {
  const batch = new PhotoBatch([photo("a"),photo("b")],"2026-12-21");
  const result = {date:{source:"page",value:"2026-12-19"},warnings:[]};
  batch.applyDate(result);
  assert.equal(result.warnings[0].code,"batch_date");
  assert.equal(result.date.value,batch.day);
  batch.advance(batch.day);
  assert.equal(batch.likelyRepeat([photo("a")]),true);
  assert.equal(batch.likelyRepeat([photo("new")]),false);
});
test("three photos, one CSV and cash balance including pesewas", () => {
  const scans = [4,0.50,13].map(amount => ({result:{entries:[{item:"Sale", amount, status:"corrected", reasons:[]}]}}));
  assert.match(dayCSV("2026-12-21",scans), /TOTAL,,17[.]50,verified/);
  assert.equal(cashBalance("17.50",17.50),0);
  assert.equal(cashBalance("17",17.50),-0.5);
  assert.equal(cashBalance("18.05",17.50),0.55);
  assert.equal(cashBalance("oops",17.50),null);
});

test("separate dates leave every photo with its own date", () => {
  const batch = new PhotoBatch([photo("a"),photo("b")],"2026-12-21");
  batch.sameDate = false;
  batch.advance("2026-12-21");
  const result = {date:{source:"page",value:"2026-12-19"},warnings:[]};
  batch.applyDate(result);
  assert.equal(result.date.value,"2026-12-19");
  assert.equal(result.date.source,"page");
});

test("two photos are counted once through correction, confirmation and CSV", () => {
  const sale = (id, time, amount, day="2026-12-21") => ({
    id, created: "2026-12-21T10:00:00." + time + "Z",
    result: {date:{value:day},total:amount, entries:[{item:"Milk",amount,status:"corrected",reasons:[]}]}
  });
  const first = sale("z","100",4);
  const second = sale("a","900",1.5);
  const another = sale("y","500",100,"2026-12-20");
  const preview = photoSummary([second,another],first);
  assert.equal(preview.total,5.5);
  assert.deepEqual(preview.photos.map(s=>s.id),["z","a"]);
  const edit = sale("a","900",2.5);
  const updated = photoSummary([first,second,another],edit);
  assert.equal(updated.total,6.5);
  assert.equal(updated.photos.length,2);
  assert.match(dayCSV("2026-12-21",updated.photos),/TOTAL,,6[.]50/);
  assert.equal(photoSummary(updated.photos).total,6.5);
});
