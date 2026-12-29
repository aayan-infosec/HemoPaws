// Load the packaged extension in a disposable Chromium profile. All web pages
// are fixtures. The only network endpoint used is a local test state service.
const {chromium}=require('playwright');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hp-guard-'));
const ext=path.join(tmp,'extension');
fs.cpSync(path.resolve(__dirname,'../browser-extension'),ext,{recursive:true});
let active=false;
const server=http.createServer((req,res)=>{
 res.setHeader('Content-Type','application/json');
 res.end(JSON.stringify({active,sites:['instagram.com']}));
});
server.listen(0,'127.0.0.1',async()=>{
 let browser;
 try {
  const bg=path.join(ext,'background.js');
  fs.writeFileSync(bg,fs.readFileSync(bg,'utf8').replace(':8765/',':'+server.address().port+'/'));
  browser=await chromium.launchPersistentContext(path.join(tmp,'profile'),{
   channel:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]
  });
  const page=await browser.newPage();
  await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<button>fixture</button>'}));
  const cover=page.locator('#hemopaws-focus-cover');

  // Start on an ordinary page so the blocked page has somewhere to go back to.
  await page.goto('https://fixture.example/start');
  active=true;
  await page.goto('https://www.instagram.com/');
  await cover.waitFor({state:'attached',timeout:5500});

  // Clicking the cat button on the cover returns to the previous page.
  const back=page.getByRole('button',{name:'Go back'});
  await back.click({timeout:3000});
  await page.waitForURL('https://fixture.example/start',{timeout:3000});
  await cover.waitFor({state:'detached',timeout:3000});

  // A blocked page reloads covered, then uncovers when focus pauses.
  await page.goto('https://www.instagram.com/');
  await cover.waitFor({state:'attached',timeout:5500});
  active=false;
  await cover.waitFor({state:'detached',timeout:5500});

  // Look-alike hosts are not covered; the cat returns to the blocked page next.
  active=true;
  await page.goto('https://instagram.com.example.org/');
  await page.waitForTimeout(1300);
  if(await cover.count()) throw Error('matched unrelated host');
  console.log('PASS extension covered www.instagram.com, cat click went back, pause uncovered, unrelated host ignored');
 }finally{
  if(browser)await browser.close();
  server.close();fs.rmSync(tmp,{recursive:true,force:true});
 }
});
