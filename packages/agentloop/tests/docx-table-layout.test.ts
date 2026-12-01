import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { previewProcessArtifactContent, type ProcessArtifact } from '../src/runtime/process-artifacts.ts';
const require=createRequire(import.meta.url), JSZip=require('jszip');
const p=(text:string)=>`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const cell=(text:string,properties='')=>`<w:tc><w:tcPr>${properties}</w:tcPr>${p(text)}</w:tc>`;
async function preview(rows:string){
 const zip=new JSZip();zip.file('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl><w:tblPr><w:tblW w:w="7200" w:type="dxa"/></w:tblPr><w:tblGrid>${[900,1800,900,3600].map(w=>`<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows}</w:tbl></w:body></w:document>`);
 const result=previewProcessArtifactContent({name:'merged.docx',path:'merged.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'} as ProcessArtifact,await zip.generateAsync({type:'nodebuffer'}));
 assert.equal(result.kind,'docx');if(result.kind!=='docx')throw Error('not DOCX');return result;
}
test('DOCX preview data retains grid widths, horizontal spans, vertical spans and empty row space',async()=>{
 const result=await preview(`<w:tr>${cell('姓名')}${cell('测试员工')}${cell('证件')}${cell('000000000000000000')}</w:tr><w:tr><w:trPr><w:trHeight w:val="480" w:hRule="atLeast"/></w:trPr>${cell('居住地址','<w:vMerge w:val="restart"/><w:vAlign w:val="center"/>')}${cell('测试市某区长地址','<w:gridSpan w:val="3"/><w:shd w:fill="F0F0F0"/>')}</w:tr><w:tr>${cell('','<w:vMerge/>')}${cell('联系电话 00000000000','<w:gridSpan w:val="3"/>')}</w:tr><w:tr>${cell('签字')}${cell('','<w:gridSpan w:val="3"/>')}</w:tr>`);
 const table=result.blocks?.[0];assert.equal(table?.type,'table');if(table?.type!=='table')throw Error('missing table');
 assert.deepEqual(table.columnWidthsTwips,[900,1800,900,3600]);assert.equal(table.widthTwips,7200);
 assert.equal(table.rows[1].cells[0].rowSpan,2);assert.equal(table.rows[2].cells[0].mergeContinuation,true);
 assert.equal(table.rows[1].cells[1].colSpan,3);assert.equal(table.rows[1].minHeightTwips,480);
 assert.equal(table.rows[1].cells[0].verticalAlign,'center');assert.equal(table.rows[1].cells[1].background,'F0F0F0');
 assert.equal(table.rows.flatMap(row=>row.cells).filter(cell=>!cell.mergeContinuation).length,9);
 const identifier=table.rows[0].cells[3].blocks[0];assert.equal(identifier?.type,'paragraph');
 if(identifier?.type==='paragraph')assert.equal(identifier.runs.map(run=>run.text).join(''),'000000000000000000');
});
test('invalid vertical merge never discards text and merge chains stop at the first noncontinuation',async()=>{
 const result=await preview(`<w:tr>${cell('A','<w:vMerge w:val="restart"/>')}${cell('B','<w:gridSpan w:val="3"/>')}</w:tr><w:tr>${cell('must remain visible','<w:vMerge/>')}${cell('C','<w:gridSpan w:val="3"/>')}</w:tr><w:tr>${cell('D','<w:vMerge/>')}${cell('E','<w:gridSpan w:val="3"/>')}</w:tr>`);
 const table=result.blocks?.[0];if(table?.type!=='table')throw Error('missing table');
 assert.equal(table.rows[0].cells[0].rowSpan,undefined);assert.ok(!table.rows[1].cells[0].mergeContinuation);
 for(const [index,text] of [[1,'must remain visible'],[2,'D']] as const){
  const cell=table.rows[index].cells[0];assert.ok(!cell.mergeContinuation);
  const block=cell.blocks[0];assert.equal(block?.type,'paragraph');
  if(block?.type==='paragraph')assert.equal(block.runs.map(run=>run.text).join(''),text);
 }
});

test('blank table paragraphs keep a writable row rather than collapsing to border height',async()=>{
 const result=await preview('<w:tr>'+cell('')+cell('','<w:gridSpan w:val="3"/>')+'</w:tr>');
 const table=result.blocks?.[0];if(table?.type!=='table')throw Error('missing table');
 assert.equal(table.rows[0].cells[0].blocks[0]?.type,'paragraph');
 const blank=table.rows[0].cells[0].blocks[0];
 if(blank?.type==='paragraph')assert.equal(blank.runs.map(run=>run.text).join(''),'');
});
