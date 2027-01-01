import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Stripe from 'stripe';

process.env.CANEOS_STORE_MODE = 'memory';
process.env.EMAIL_PROVIDER = 'test';
process.env.STRIPE_SECRET_KEY = 'sk_test_mock_reminders';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_local_reminders';

const store = await import('../netlify/lib/store.mjs');
const { saveSubscriber, getSubscriberByEmail } = await import('../netlify/lib/subscribers.mjs');
const { listTestEmails } = await import('../netlify/lib/email.mjs');
const { runScheduledBillingReminders } = await import('../netlify/lib/billing-reminders.mjs');
const { default: webhook } = await import('../netlify/functions/webhook.mjs');

const DAY = 86400;
const stripe = new Stripe('sk_test_mock_reminders');
let subs, customers, prices, schedules, seq = 0;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const parts = u.pathname.split('/').filter(Boolean);
  const maps = { subscriptions: subs, customers, prices, subscription_schedules: schedules };
  let body;
  if (parts[1] === 'subscriptions' && !parts[2]) {
    body = { object:'list', has_more:false, data:Object.values(subs).filter(s => !u.searchParams.get('status') || s.status === u.searchParams.get('status')) };
  } else {
    body = maps[parts[1]]?.[parts[2]];
  }
  res.setHeader('Content-Type','application/json');
  if (!body) {
    res.statusCode = 404;
    res.end(JSON.stringify({error:{type:'invalid_request_error',code:'resource_missing',message:'missing'}}));
  } else res.end(JSON.stringify(body));
});

test.before(async () => {
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  process.env.STRIPE_API_BASE = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { await new Promise(r => server.close(r)); });

function reset() {
  store.clearMemoryStores();
  subs = {}; customers = {}; schedules = {};
  prices = {
    price_m:{id:'price_m',lookup_key:'caneos_individual_monthly',unit_amount:2900,currency:'usd',recurring:{interval:'month',interval_count:1},metadata:{}},
    price_y:{id:'price_y',lookup_key:'caneos_individual_yearly',unit_amount:29900,currency:'usd',recurring:{interval:'year',interval_count:1},metadata:{}},
    price_f:{id:'price_f',lookup_key:'caneos_family_yearly',unit_amount:49900,currency:'usd',recurring:{interval:'year',interval_count:1},metadata:{}},
  };
  process.env.EMAIL_PROVIDER = 'test';
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock_reminders';
}

async function fixture({trial=true, yearly=false, days=trial?7:30, sub:subChanges={}, record:recordChanges={}} = {}) {
  const n = ++seq;
  const end = Math.floor(Date.now()/1000) + days*DAY;
  const price = prices[yearly?'price_y':'price_m'];
  const sub = {
    id:'sub_'+n, object:'subscription', livemode:false, customer:'cus_'+n,
    status:trial?'trialing':'active', trial_end:trial?end:null,
    currency:'usd', cancel_at_period_end:false, cancel_at:null,
    metadata:{caneos_tier:yearly?'family':'individual'},
    items:{data:[{price:yearly&&!trial?prices.price_f:price,quantity:1,current_period_end:end}]},
    ...subChanges,
  };
  // Keep identifiers stable for the fixture.
  const customerId = 'cus_'+n;
  if (!subChanges.customer) sub.customer=customerId;
  subs[sub.id]=sub;
  const email=recordChanges.email || ('buyer'+n+'@example.com');
  customers[sub.customer]={id:sub.customer,object:'customer',email,metadata:{}};
  await store.setJSON('subscribers','email:'+email,{
    email,customer_id:sub.customer,subscription_id:sub.id,tier:yearly?'family':'individual',status:'active',...recordChanges,
  });
  await store.setJSON('subscribers','cust:'+sub.customer,{email});
  return {sub,email,end};
}

async function deliver(type, object, {id='evt_'+(++seq),livemode=false,bad=false}={}) {
  const payload=JSON.stringify({id,object:'event',type,livemode,data:{object}});
  const signature=stripe.webhooks.generateTestHeaderString({payload,secret:bad?'wrong':process.env.STRIPE_WEBHOOK_SECRET});
  const res=await webhook(new Request('http://localhost/api/webhook',{method:'POST',headers:{'stripe-signature':signature},body:payload}));
  return {status:res.status,body:await res.json()};
}
const billingEmails=async()=> (await listTestEmails()).filter(e=>['trial_ending','annual_renewal','payment_failed'].includes(e.kind));

test('scheduler sends trial and annual reminders at the right time without duplicates',async()=>{
  reset();
  const trial=await fixture({trial:true,days:7});
  const early=await fixture({trial:true,days:10});
  const annual=await fixture({trial:false,yearly:true,days:30});
  const annualEarly=await fixture({trial:false,yearly:true,days:45});
  const monthly=await fixture({trial:false,yearly:false,days:5});

  const run=await runScheduledBillingReminders();
  assert.equal(run.sent,2);
  let emails=await billingEmails();
  assert.deepEqual(emails.map(e=>e.to).sort(),[trial.email,annual.email].sort());
  const t=emails.find(e=>e.to===trial.email);
  assert.match(t.text,/\$29\.00 USD per month/);
  assert.match(t.text,/If you cancel during your trial, you will not be charged/);
  assert.match(t.html,/#0066CC/);
  assert.match(t.html,/https:\/\/www\.os\.cane\.capital\/account\//);
  const a=emails.find(e=>e.to===annual.email);
  assert.match(a.text,/\$499\.00 USD per year/);
  assert.match(a.subject,/annual plan renews/);

  assert.equal((await runScheduledBillingReminders()).sent,0);
  for (const [type,obj] of [
    ['customer.subscription.trial_will_end',trial.sub],
    ['invoice.upcoming',{object:'invoice',id:null,customer:annual.sub.customer,subscription:annual.sub.id}],
  ]) {
    const r=await deliver(type,obj);
    assert.equal(r.status,200);
    assert.equal(r.body.reminder.reason,'already_sent');
  }
  await runScheduledBillingReminders({now:Math.floor(Date.now()/1000)+20*DAY});
  emails=await billingEmails();
  assert.equal(emails.filter(e=>e.to===annualEarly.email).length,1);
  assert.equal(emails.filter(e=>e.to===monthly.email).length,0);
  // The early trial's date has passed in this advanced run, so no late email is sent.
  assert.equal(emails.filter(e=>e.to===early.email).length,0);
});

test('signed webhook fallbacks send reminders and reject invalid signatures',async()=>{
  reset();
  const trial=await fixture({trial:true,yearly:true,days:3});
  const annual=await fixture({trial:false,yearly:true,days:3});
  assert.equal((await deliver('customer.subscription.trial_will_end',trial.sub,{bad:true})).status,400);
  assert.equal((await billingEmails()).length,0);

  const t=await deliver('customer.subscription.trial_will_end',trial.sub,{id:'evt_trial_same'});
  assert.equal(t.status,200);
  assert.equal(t.body.reminder.sent,true);
  assert.equal((await deliver('customer.subscription.trial_will_end',trial.sub,{id:'evt_trial_same'})).body.duplicate,true);

  const initial=await deliver('invoice.upcoming',{customer:trial.sub.customer,subscription:trial.sub.id});
  assert.equal(initial.body.reminder.reason,'covered_by_trial_reminder');
  const a=await deliver('invoice.upcoming',{customer:annual.sub.customer,parent:{subscription_details:{subscription:annual.sub.id}}});
  assert.equal(a.body.reminder.sent,true);
  assert.equal((await billingEmails()).length,2);
  assert.equal((await getSubscriberByEmail(trial.email)).status,'active');
});

test('canceled, revoked, comp, monitoring and unrelated records get no billing email',async()=>{
  reset();
  const cases=[];
  cases.push(await fixture({sub:{cancel_at_period_end:true}}));
  cases.push(await fixture({sub:{cancel_at:Math.floor(Date.now()/1000)+DAY}}));
  cases.push(await fixture({record:{status:'revoked'}}));
  cases.push(await fixture({record:{comp:true,internal:true}}));
  cases.push(await fixture({record:{monitoring:true,internal:true}}));
  cases.push(await fixture({record:{email:'kane@comp.caneos.invalid'}}));
  cases.push(await fixture({sub:{metadata:{caneos_tier:'individual',caneos_monitoring:'true'}}}));
  cases.push(await fixture({record:{test_seed:true}}));
  const customerMarked=await fixture();
  customers[customerMarked.sub.customer].metadata={caneos_monitoring:'true'};
  cases.push(customerMarked);
  const other=await fixture({sub:{metadata:{},items:{data:[{price:{id:'price_other',lookup_key:'other',unit_amount:100,currency:'usd',recurring:{interval:'month'}},quantity:1,current_period_end:Math.floor(Date.now()/1000)+DAY}]}}});
  await store.deleteKey('subscribers','cust:'+other.sub.customer);
  await store.deleteKey('subscribers','email:'+other.email);

  await runScheduledBillingReminders();
  for(const c of cases){
    assert.equal((await deliver('customer.subscription.trial_will_end',c.sub)).status,200);
  }
  for(let i=3;i<cases.length;i++){
    const c=cases[i];
    const invoice={id:'in_ex_'+i,customer:c.sub.customer,customer_email:c.email,subscription:c.sub.id,status:'open',amount_due:2900,currency:'usd',attempt_count:1};
    let r;
    if(c===customerMarked || c.sub.metadata?.caneos_monitoring==='true'){
      const {handleStripeEvent}=await import('../netlify/lib/subscribers.mjs');
      const body=await handleStripeEvent({id:'evt_current_'+i,type:'invoice.payment_failed',livemode:false,data:{object:invoice}},{
        checkCurrent:true,
        stripe:{invoices:{retrieve:async()=>invoice},customers:{retrieve:async()=>customers[c.sub.customer]},subscriptions:{retrieve:async()=>c.sub}},
      });
      r={status:200,body};
    }else{
      r=await deliver('invoice.payment_failed',invoice);
    }
    assert.equal(r.status,200);
    const emails = await billingEmails();
    assert.equal(emails.some(e=>e.to===c.email),false);
    assert.equal(r.body.reminder.reason,'excluded');
  }
  assert.equal((await billingEmails()).length,0);
});

test('scheduled downgrade uses the next plan and price',async()=>{
  reset();
  const f=await fixture({trial:false,yearly:true,days:30});
  f.sub.schedule='sub_sched_1';
  schedules.sub_sched_1={id:'sub_sched_1',status:'active',end_behavior:'release',phases:[
    {start_date:f.end-365*DAY,end_date:f.end,items:[{price:'price_f',quantity:1}]},
    {start_date:f.end,end_date:f.end+365*DAY,items:[{price:'price_y',quantity:1}]},
  ]};
  const r=await deliver('invoice.upcoming',{customer:f.sub.customer,subscription:f.sub.id});
  assert.equal(r.status,200);
  const [e]=await billingEmails();
  assert.match(e.text,/CaneOS Individual/);
  assert.match(e.text,/\$299\.00 USD per year/);
});

test('failed payments mark past due and send one email per attempt',async()=>{
  reset();
  const f=await fixture({trial:false});
  const invoice={id:'in_1',customer:f.sub.customer,customer_email:f.email,subscription:f.sub.id,status:'open',amount_due:2900,amount_remaining:2900,currency:'usd',attempt_count:1,auto_advance:true,next_payment_attempt:Math.floor(Date.now()/1000)+3*DAY};
  const first=await deliver('invoice.payment_failed',invoice,{id:'evt_fail_1'});
  assert.equal(first.status,200);
  assert.equal(first.body.reminder.sent,true);
  assert.equal((await getSubscriberByEmail(f.email)).status,'past_due');
  await deliver('invoice.payment_failed',invoice);
  assert.equal((await billingEmails()).length,1);
  assert.match((await billingEmails())[0].text,/Stripe will retry the payment automatically/);

  await deliver('invoice.payment_failed',{...invoice,attempt_count:2,next_payment_attempt:null});
  const emails=await billingEmails();
  assert.equal(emails.length,2);
  assert.doesNotMatch(emails[1].text,/Stripe will retry/);
  await deliver('invoice.payment_failed',{...invoice,id:'in_paid',status:'paid'});
  assert.equal((await billingEmails()).length,2);
});

test('email delivery failure returns an error and Stripe retry sends the email',async()=>{
  reset();
  const f=await fixture();
  process.env.STRIPE_SECRET_KEY='sk_live_mock_reminders';
  process.env.RESEND_API_KEY='local-test-key';
  process.env.EMAIL_PROVIDER='resend';
  f.sub.livemode=true;
  const original=globalThis.fetch;
  const calls=[];
  globalThis.fetch=async(url,opts)=>{
    if(String(url)==='https://api.resend.com/emails'){
      calls.push(opts);
      if(calls.length===1)return new Response('temporary failure',{status:500});
      return new Response(JSON.stringify({id:'resend_local_1'}),{status:200,headers:{'Content-Type':'application/json'}});
    }
    return original(url,opts);
  };
  try{
    const mismatch=await deliver('customer.subscription.trial_will_end',f.sub,{livemode:false});
    assert.equal(mismatch.body.reminder.reason,'mode_mismatch');
    const fail=await deliver('customer.subscription.trial_will_end',f.sub,{id:'evt_retry',livemode:true});
    assert.equal(fail.status,500);
    const ok=await deliver('customer.subscription.trial_will_end',f.sub,{id:'evt_retry',livemode:true});
    assert.equal(ok.status,200);
    assert.equal(ok.body.reminder.sent,true);
    assert.equal(calls.length,2);
    assert.equal(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key']);
    assert.equal(calls[0].body,calls[1].body);
  }finally{
    globalThis.fetch=original;
    process.env.EMAIL_PROVIDER='test';
    process.env.STRIPE_SECRET_KEY='sk_test_mock_reminders';
    delete process.env.RESEND_API_KEY;
  }
});
