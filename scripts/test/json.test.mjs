// node --test scripts/test/json.test.mjs — scripts/verify/json.mjs dil sözleşmesi (eval'siz yol çıkarıcı).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MISSING, evaluate } from '../verify/json.mjs';

const DOC = {
  items: [
    { id: 'a1', name: 'dev', status: 'active', user: { email: 'bob@acme.test' }, tags: ['x'] },
    { id: 'a2', name: 'ops', status: 'invited', user: { email: 'erin@acme.test' }, tags: [] },
    { id: 'a3', name: 'qa', status: 'active', user: { email: 'carol@acme.test' }, tags: ['y'] },
  ],
  error: { code: 'NOT_FOUND' },
  n: 0,
  flag: false,
  nil: null,
  memberIds: ['u1', 'u2'],
};
const ev = (expr) => evaluate(DOC, expr);

test('alan, indeks, ilkel değerler', () => {
  assert.equal(ev('.error.code'), 'NOT_FOUND');
  assert.equal(ev('.items[1].id'), 'a2');
  assert.equal(ev('.n'), '0');
  assert.equal(ev('.flag'), 'false');
  assert.equal(ev('.nil'), 'null');
  assert.equal(ev('.items[0].user'), '{"email":"bob@acme.test"}');
  assert.equal(ev('.yok'), MISSING);
  assert.equal(ev('.items[9].id'), MISSING);
});

test('alana göre bulma (noktalı alan dahil) ve filtre sayısı', () => {
  assert.equal(ev('.items[name=qa].id'), 'a3');
  assert.equal(ev('.items[user.email=erin@acme.test].status'), 'invited');
  assert.equal(ev('.items[name=yok].id'), MISSING);
  assert.equal(ev('.items[?status=active]|len'), '2');
  assert.equal(ev('.items[?status=yok]|len'), '0');
  assert.equal(ev('.items[?status=active]'), JSON.stringify([DOC.items[0], DOC.items[2]]));
});

test('eşle + içerme; eksik yolda içerme kanıt değildir → <yok>', () => {
  assert.equal(ev('.items[*].id|json'), '["a1","a2","a3"]');
  assert.equal(ev('.items[*].user.email|has:carol@acme.test'), 'true');
  assert.equal(ev('.items[*].id|has:a9'), 'false');
  assert.equal(ev('.memberIds|has:u2'), 'true');
  // alan adı değişti / gövde hata döndü: false değil <yok> (olumsuz kontrol veri yokken yeşil yanmaz)
  assert.equal(ev('.memberIdz|has:u1'), MISSING);
  assert.equal(ev('.error|has:x'), MISSING);
  assert.equal(ev('.items[*].cachee|has:true'), MISSING);
  assert.equal(ev('.items[*].cachee|json'), MISSING);
  // boş dizi geçerli kanıttır
  assert.equal(evaluate({ a: [] }, '.a|has:x'), 'false');
  assert.equal(evaluate({ a: [] }, '.a[*].id|len'), '0');
});

test('sözdizimi hataları fırlatır', () => {
  assert.throws(() => ev('.items['), SyntaxError);
  assert.throws(() => ev('items'), SyntaxError);
  assert.throws(() => ev('.a|bilinmeyen'), SyntaxError);
  // [*] sonrası yalnızca .alan / [N] öğe başına uygulanır; süzgeç / ikinci eşleme belirsiz → hata
  assert.throws(() => ev('.items[*].tags[*]'), SyntaxError);
  assert.throws(() => ev('.items[*][name=qa]'), SyntaxError);
  // veriden bağımsız: alan yokken de, boş dizide de aynı sınıf
  assert.throws(() => evaluate({}, '.x[*][a=b]'), SyntaxError);
  assert.throws(() => evaluate({ x: [] }, '.x[*][a=b]'), SyntaxError);
});

test('__proto__ / constructor yalnızca okunur, prototip zinciri dönmez', () => {
  assert.equal(ev('.__proto__'), MISSING);
  assert.equal(ev('.items[0].constructor'), MISSING);
});
