// 浏览器验证脚本。使用 Playwright 自带的 Chromium 或本机 Microsoft Edge。
import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.YOLO_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath);
const origin = process.env.YOLO_TEST_ORIGIN ?? 'http://127.0.0.1:18080';
const browser = await chromium.launch({headless:true, ...(process.env.YOLO_BROWSER_CHANNEL ? {channel:process.env.YOLO_BROWSER_CHANNEL} : {})});
try{
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin);
  await page.getByLabel('账号',{exact:true}).fill('test-admin');
  await page.getByLabel('密码',{exact:true}).fill(process.env.YOLO_TEST_ADMIN_PASSWORD??'isolated-test-account-27');
  await page.getByRole('button',{name:/^登\s*录$/}).click();
  await page.getByRole('heading',{name:'运行总览'}).waitFor();
  await page.getByRole('menuitem',{name:'边缘节点'}).click();
  await page.getByRole('button',{name:/^查\s*看$/}).first().click();
  const drawer = page.getByRole('dialog');
  const edge = (await drawer.locator('p.mono').innerText()).trim();
  const resource = async path => {
    const response = await page.request.get(origin+'/api'+path);
    assert(response.ok(),path+' '+response.status());
    return response.json();
  };
  async function written(path, click) {
    const [response] = await Promise.all([
      page.waitForResponse(response=>response.url()===origin+'/api'+path && response.request().method()==='PUT'),
      click(),
    ]);
    assert(response.ok(),path+' '+response.status());
  }
  const target = '/edges/'+edge+'/config';
  const {device: initialDevice} = await resource(target);
  const otherDevice = initialDevice==='GPU'?'CPU':'GPU';
  const option = name=>drawer.locator('.ant-segmented').getByText(name,{exact:true});
  try {
    await written('/edges/'+edge+'/device',()=>option(otherDevice).click());
    assert.equal((await resource(target)).device,otherDevice);
  } finally {
    await written('/edges/'+edge+'/device',()=>option(initialDevice).click());
  }
  await page.getByRole('button',{name:'添加工位'}).click();
  await page.getByText('离散工件设置',{exact:true}).waitFor();
  await drawer.getByText('连续工件',{exact:true}).click();
  await page.getByText('连续工件设置',{exact:true}).waitFor();
  assert.equal(await page.getByText('离散工件设置',{exact:true}).count(),0);
  const name = '浏览器验证工位 '+Date.now();
  await page.getByLabel('工位名称',{exact:true}).fill(name);
  await page.getByLabel('缺陷判定阈值',{exact:true}).fill('0.45');
  await page.getByLabel('正常件保留天数',{exact:true}).fill('9');
  await page.getByRole('button',{name:'保存并下发'}).click();
  await page.getByText(name,{exact:true}).waitFor();
  const station = (await resource(target)).stations.find(station=>station.name===name);
  assert.equal(station.work_mode,'CONTINUOUS');
  assert.equal(station.defect_threshold,.45);
  assert.equal(station.retention_days,9);
  await drawer.locator('.ant-drawer-close').click();
  await drawer.waitFor({state:'hidden'});
  await page.getByRole('menuitem',{name:'模型与训练'}).click();
  const settings = '/training/settings';
  const original = await resource(settings);
  async function setTrainingDevice(name) {
    await page.locator('.ant-select').filter({has:page.getByLabel('训练设备',{exact:true})}).click();
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option').getByText(name,{exact:true}).click();
    await written(settings,()=>page.getByRole('button',{name:'保存训练设置'}).click());
  }
  const newDevice = original.device==='GPU'?'CPU':'GPU';
  try {
    await setTrainingDevice(newDevice);
    assert.equal((await resource(settings)).device,newDevice);
  } finally {
    await setTrainingDevice(original.device);
  }
  assert.equal(errors.length,0,errors.join('\n'));
  console.log('Web e2e: 登录、Edge 工作模式、阈值、留存和 A/D 计算设备配置通过');
}finally{await browser.close();}
