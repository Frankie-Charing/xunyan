import test from 'node:test'
import assert from 'node:assert/strict'
import { strToU8, zipSync } from 'fflate'
import { officeText } from '../dist-main/main/office.js'

test('Excel uses workbook order, cell labels and cached values without evaluating formulas', () => {
  const parts = {
    'xl/workbook.xml': '<workbook xmlns:r="urn:rels"><sheets><sheet name="预算" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet2.xml': '<worksheet><row><c r="A1" t="s"><v>0</v></c><c r="B1"><f>2+3</f><v>5</v></c><c r="C1"><f>7+3</f></c></row></worksheet>',
    'xl/sharedStrings.xml': '<sst><si><t>样品</t></si></sst>',
    'xl/charts/chart1.xml': '<chart/>',
  }
  const result = officeText(zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)]))), true)
  assert.match(result.text, /工作表 预算\]\nA1: 样品\tB1: 5\tC1: 待核/)
  assert.equal(result.embedded, true)
  assert.equal(result.issues.length, 1)
})
