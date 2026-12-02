const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_KEY = process.env.ADMIN_KEY;

if (!DATABASE_URL) throw new Error("Tsy voafaritra ny DATABASE_URL.");
if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error("JWT_SECRET dia tsy maintsy manana tarehintsoratra 32 farafahakeliny.");

app.use(express.json({ limit: "2mb" }));
const useSSL = DATABASE_URL.includes("render.com") || DATABASE_URL.includes("sslmode=require");
const dbConfig = {
  connectionString: DATABASE_URL,
  ssl: useSSL ? { rejectUnauthorized: false } : undefined
};

// Ity pool ity no mamorona schema locaux ao amin'ilay PostgreSQL efa misy.
const setupPool = new Pool(dbConfig);

// Ny serveur LOCAUX dia mampiasa ny schema locaux irery ihany.
const pool = new Pool({
  ...dbConfig,
  options: "-c search_path=locaux"
});

const COMMISSION_RATE = 0.15;
const TIRCE_RATE = 0.30;
const WITHDRAW_FEE_RATE = 0.05;
const MIN_DEPOSIT = 500;
const MIN_WITHDRAW = 1000;
const ROUND_SECONDS = 90;
const FINISHED_DISPLAY_MS = 10000;
// ID hafa noho ny INTERNATIONAL mba tsy hifandona ny advisory lock.
const GAME_LOCK_ID = 731903;
const TABLES = ["PETIT", "MOYEN", "VIP"];
const PRICES = { PETIT: 200, MOYEN: 500, VIP: 1000 };
const money = n => Math.round(Number(n) || 0);
const now = () => new Date().toISOString();
const wallets = [
  { id: "yas", network: "YAS MONEY", address: "0340262175 - Tompony: Paul", type: "mobile", currency: "MGA" },
  { id: "orange", network: "ORANGE MONEY", address: "0373569233 - Tompony: Romario", type: "mobile", currency: "MGA" },
  { id: "airtel", network: "AIRTEL MONEY", address: "0352368915 - Tompony: Romario", type: "mobile", currency: "MGA" }
];

function normalizeNumero(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("00261")) d = d.slice(2);
  if (d.startsWith("0")) d = "261" + d.slice(1);
  if (!d.startsWith("261")) d = "261" + d;
  return "+" + d;
}
function validMadagascarNumber(n) { return /^\+261(32|33|34|38)\d{7}$/.test(n); }
function numeroVariants(raw) {
  const n = normalizeNumero(raw), d = n.replace(/\D/g, ""), local = "0" + d.slice(3);
  return [...new Set([n, d, local, d.slice(3), "+" + local])];
}
async function findUserByNumero(numero) {
  return (await pool.query("SELECT * FROM users WHERE numero = ANY($1) LIMIT 1", [numeroVariants(numero)])).rows[0] || null;
}
async function getUser(req) {
  return (await pool.query("SELECT * FROM users WHERE id=$1", [req.user.id])).rows[0] || null;
}
function publicUser(u) {
  return { id: u.id, username: u.username || "", nom: u.nom, pays: u.pays, numero: u.numero, address: u.address || "", balance: money(u.balance) };
}
function auth(req, res, next) {
  const h = req.headers.authorization || "", token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return res.status(401).json({ message: "Tsy mbola niditra ianao. Midira indray." });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch { return res.status(401).json({ message: "Tapitra ny fotoam-pidiranao. Midira indray." }); }
}
function isAdmin(req, res, next) {
  if (!ADMIN_KEY) return res.status(503).json({ message: "Tsy mbola voafaritra ny lakilen'ny mpitantana." });
  if (req.headers["x-admin-key"] !== ADMIN_KEY) return res.status(403).json({ message: "Tsy nahazo alalana." });
  next();
}
function secureShuffle(arr) {
  const r = [...arr];
  for (let i = r.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [r[i], r[j]] = [r[j], r[i]]; }
  return r;
}
function madagascarMinutes() {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Indian/Antananarivo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  return Number(parts.find(p => p.type === "hour").value) * 60 + Number(parts.find(p => p.type === "minute").value);
}

async function initDB() {
  // Mamorona toerana misaraka ho an'ny LOCAUX, tsy mikitika public/INTERNATIONAL.
  await setupPool.query("CREATE SCHEMA IF NOT EXISTS locaux");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, nom TEXT NOT NULL, pays TEXT, numero TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL, withdrawal_password TEXT, balance NUMERIC(18,0) DEFAULT 0,
      address TEXT DEFAULT '', username TEXT, age_confirmed BOOLEAN DEFAULT FALSE,
      terms_accepted BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS withdrawal_password TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS balance NUMERIC(18,0) DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS address TEXT DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS age_confirmed BOOLEAN DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    UPDATE users SET address='ML-MGA-' || LPAD(id::text,6,'0') WHERE address IS NULL OR address='';
    CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users(username) WHERE username IS NOT NULL;

    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), nom TEXT, numero TEXT, method TEXT,
      amount NUMERIC(18,0), reference TEXT, status TEXT DEFAULT 'pending', date TEXT,
      wallet_id TEXT, currency TEXT DEFAULT 'MGA', proof TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE deposits ADD COLUMN IF NOT EXISTS wallet_id TEXT;
    ALTER TABLE deposits ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'MGA';
ALTER TABLE deposits ALTER COLUMN currency SET DEFAULT 'MGA';
    ALTER TABLE deposits ADD COLUMN IF NOT EXISTS proof TEXT;
    ALTER TABLE deposits ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

    CREATE TABLE IF NOT EXISTS supports (id SERIAL PRIMARY KEY,user_id INTEGER REFERENCES users(id),nom TEXT,numero TEXT,message TEXT,date TEXT,created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS lucky_tickets (
      id SERIAL PRIMARY KEY,user_id INTEGER REFERENCES users(id),numbers JSONB NOT NULL,round_id INTEGER,
      category TEXT DEFAULT 'PETIT',stake NUMERIC(18,0) DEFAULT 0,matched_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',prize NUMERIC(18,0) DEFAULT 0,created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE lucky_tickets ADD COLUMN IF NOT EXISTS round_id INTEGER;
    ALTER TABLE lucky_tickets ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'PETIT';
    ALTER TABLE lucky_tickets ADD COLUMN IF NOT EXISTS stake NUMERIC(18,0) DEFAULT 0;
    ALTER TABLE lucky_tickets ADD COLUMN IF NOT EXISTS matched_count INTEGER DEFAULT 0;
    ALTER TABLE lucky_tickets ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending';
    ALTER TABLE lucky_tickets ADD COLUMN IF NOT EXISTS prize NUMERIC(18,0) DEFAULT 0;

    CREATE TABLE IF NOT EXISTS game_rounds (
      id SERIAL PRIMARY KEY,table_type TEXT DEFAULT 'PETIT',status TEXT DEFAULT 'open',
      opened_at TIMESTAMPTZ DEFAULT NOW(),closes_at TIMESTAMPTZ,draw_order JSONB DEFAULT '[]',
      drawn_numbers JSONB DEFAULT '[]',total_stake NUMERIC(18,0) DEFAULT 0,commission NUMERIC(18,0) DEFAULT 0,
      tirce_pool NUMERIC(18,0) DEFAULT 0,quinte_pool NUMERIC(18,0) DEFAULT 0,
      tirce_paid NUMERIC(18,0) DEFAULT 0,quinte_paid NUMERIC(18,0) DEFAULT 0,
      carryover NUMERIC(18,0) DEFAULT 0,quinte_carry NUMERIC(18,0) DEFAULT 0,
      tirce_carry NUMERIC(18,0) DEFAULT 0,carryover_claimed BOOLEAN DEFAULT FALSE,
      winner_ticket_id INTEGER,prize NUMERIC(18,0) DEFAULT 0,finished_at TIMESTAMPTZ
    );
    ALTER TABLE game_rounds ADD COLUMN IF NOT EXISTS table_type TEXT DEFAULT 'PETIT';
    ALTER TABLE game_rounds ADD COLUMN IF NOT EXISTS quinte_carry NUMERIC(18,0) DEFAULT 0;
    ALTER TABLE game_rounds ADD COLUMN IF NOT EXISTS tirce_carry NUMERIC(18,0) DEFAULT 0;
    ALTER TABLE game_rounds ADD COLUMN IF NOT EXISTS carryover_claimed BOOLEAN DEFAULT FALSE;

    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,user_id INTEGER REFERENCES users(id),nom TEXT,numero TEXT,
      amount NUMERIC(18,0),fee NUMERIC(18,0),payout NUMERIC(18,0),method TEXT,
      destination TEXT,principal_wallet TEXT DEFAULT '',status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW(),processed_at TIMESTAMPTZ
    );
    ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS principal_wallet TEXT DEFAULT '';
    CREATE TABLE IF NOT EXISTS platform_wallet (
      id INTEGER PRIMARY KEY DEFAULT 1,commission_balance NUMERIC(18,0) DEFAULT 0,
      quinte_carryover NUMERIC(18,0) DEFAULT 0,tirce_carryover NUMERIC(18,0) DEFAULT 0,
      commission_address TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS deposits_user_id_idx ON deposits(user_id);
    CREATE INDEX IF NOT EXISTS supports_user_id_idx ON supports(user_id);
    CREATE INDEX IF NOT EXISTS lucky_tickets_user_id_idx ON lucky_tickets(user_id);
    CREATE INDEX IF NOT EXISTS lucky_tickets_round_id_idx ON lucky_tickets(round_id);
    CREATE INDEX IF NOT EXISTS game_rounds_table_idx ON game_rounds(table_type,id DESC);
    CREATE INDEX IF NOT EXISTS withdrawals_user_id_idx ON withdrawals(user_id);
  `);
  await pool.query("INSERT INTO platform_wallet(id) VALUES(1) ON CONFLICT(id) DO NOTHING");
  console.log("MADA LUCKY LOCAUX: PostgreSQL vonona.");
}

async function createRoundInTx(client, tableType) {
  const active = await client.query("SELECT * FROM game_rounds WHERE table_type=$1 AND status IN ('open','drawing') ORDER BY id DESC LIMIT 1 FOR UPDATE", [tableType]);
  if (active.rows.length) return active.rows[0];
  const carry = await client.query("SELECT id,quinte_carry,tirce_carry FROM game_rounds WHERE table_type=$1 AND carryover_claimed=FALSE AND (quinte_carry>0 OR tirce_carry>0) FOR UPDATE", [tableType]);
  let q=0,t=0;
  for (const row of carry.rows) { q+=Number(row.quinte_carry||0); t+=Number(row.tirce_carry||0); await client.query("UPDATE game_rounds SET carryover_claimed=TRUE WHERE id=$1",[row.id]); }
  return (await client.query("INSERT INTO game_rounds(table_type,status,closes_at,quinte_pool,tirce_pool) VALUES($1,'open',NOW()+($4*INTERVAL '1 second'),$2,$3) RETURNING *",[tableType,money(q),money(t),ROUND_SECONDS])).rows[0];
}
async function ensureAllTables() {
  const c=await pool.connect();
  try { await c.query("BEGIN"); const l=await c.query("SELECT pg_try_advisory_xact_lock($1) locked",[GAME_LOCK_ID]); if(!l.rows[0].locked){await c.query("ROLLBACK");return;} for(const t of TABLES){const r=(await c.query("SELECT * FROM game_rounds WHERE table_type=$1 ORDER BY id DESC LIMIT 1 FOR UPDATE",[t])).rows[0];if(!r||r.status==="cancelled")await createRoundInTx(c,t);} await c.query("COMMIT"); }
  catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;} finally{c.release();}
}
async function finishRound(client,round,tickets,drawn) {
  const qw=tickets.filter(t=>Array.isArray(t.numbers)&&t.numbers.length===5&&t.numbers.map(Number).every(n=>drawn.includes(n)));
  const tw=tickets.filter(t=>Number(t.matched_count)>=3&&Number(t.matched_count)<5);
  const qp=Number(round.quinte_pool||0),tp=Number(round.tirce_pool||0);
  let qpaid=0,tpaid=0,qcarry=0,tcarry=0;
  if(qw.length){qpaid=money(qp);const share=Math.floor(qpaid/qw.length);for(const x of qw){await client.query("UPDATE lucky_tickets SET status='winner',prize=COALESCE(prize,0)+$1 WHERE id=$2",[share,x.id]);await client.query("UPDATE users SET balance=balance+$1 WHERE id=$2",[share,x.user_id]);}}
  else qcarry=qp;
  if(tw.length){tpaid=money(tp);const share=Math.floor(tpaid/tw.length);for(const x of tw){await client.query("UPDATE lucky_tickets SET status=CASE WHEN status='winner' THEN status ELSE 'tirce' END,prize=COALESCE(prize,0)+$1 WHERE id=$2",[share,x.id]);await client.query("UPDATE users SET balance=balance+$1 WHERE id=$2",[share,x.user_id]);}}
  else tcarry=tp;
  await client.query("UPDATE lucky_tickets SET status='played' WHERE round_id=$1 AND status='pending'",[round.id]);
  await client.query("UPDATE game_rounds SET status='finished',drawn_numbers=$1,winner_ticket_id=$2,prize=$3,tirce_paid=$4,quinte_paid=$5,carryover=$6,quinte_carry=$7,tirce_carry=$8,finished_at=NOW() WHERE id=$9",[JSON.stringify(drawn),qw[0]?.id||null,qpaid+tpaid,tpaid,qpaid,qcarry+tcarry,qcarry,tcarry,round.id]);
}
let engineBusy=false;
async function engineStep(){
  if(engineBusy)return;engineBusy=true;const c=await pool.connect();
  try{
    await c.query("BEGIN");const lock=await c.query("SELECT pg_try_advisory_xact_lock($1) locked",[GAME_LOCK_ID]);if(!lock.rows[0].locked){await c.query("ROLLBACK");return;}
    for(const tbl of TABLES){
      const r=(await c.query("SELECT * FROM game_rounds WHERE table_type=$1 ORDER BY id DESC LIMIT 1 FOR UPDATE",[tbl])).rows[0];
      if(!r||r.status==="cancelled"){await createRoundInTx(c,tbl);continue;}
      if(r.status==="finished"){if(r.finished_at&&Date.now()-new Date(r.finished_at).getTime()>=FINISHED_DISPLAY_MS)await createRoundInTx(c,tbl);continue;}
      if(r.status==="open"){if(new Date(r.closes_at).getTime()>Date.now())continue;await c.query("UPDATE game_rounds SET status='drawing',draw_order=$1,drawn_numbers='[]' WHERE id=$2",[JSON.stringify(secureShuffle(Array.from({length:30},(_,i)=>i+1))),r.id]);continue;}
      const drawn=Array.isArray(r.drawn_numbers)?[...r.drawn_numbers]:[],order=Array.isArray(r.draw_order)?r.draw_order:[];
      if(drawn.length<order.length)drawn.push(Number(order[drawn.length]));
      const tickets=(await c.query("SELECT * FROM lucky_tickets WHERE round_id=$1 ORDER BY id",[r.id])).rows;
      for(const t of tickets){const nums=Array.isArray(t.numbers)?t.numbers.map(Number):[];t.matched_count=nums.filter(n=>drawn.includes(n)).length;await c.query("UPDATE lucky_tickets SET matched_count=$1,status=CASE WHEN $1>=3 AND $1<5 AND status='pending' THEN 'tirce' ELSE status END WHERE id=$2",[t.matched_count,t.id]);}
      const winner=tickets.some(t=>Array.isArray(t.numbers)&&t.numbers.length===5&&t.numbers.map(Number).every(n=>drawn.includes(n)));
      await c.query("UPDATE game_rounds SET drawn_numbers=$1 WHERE id=$2",[JSON.stringify(drawn),r.id]);
      if(winner||drawn.length>=30)await finishRound(c,r,tickets,drawn);
    }
    await c.query("COMMIT");
  }catch(e){await c.query("ROLLBACK").catch(()=>{});console.error("OLANA MILA:",e);}
  finally{c.release();engineBusy=false;}
}

app.get("/api/status",async(req,res)=>{try{await pool.query("SELECT 1");res.json({ok:true,database:"connected",platform:"MADA LUCKY LOCAUX",currency:"MGA"});}catch{res.status(500).json({ok:false,database:"error"});}});
app.post("/api/register",async(req,res)=>{
  try{
    let {username,nom,pays,numero,password,confirmPassword,ageConfirmed,termsAccepted}=req.body||{};
    username=String(username||"").trim();nom=String(nom||"").trim();pays="Madagascar";numero=normalizeNumero(numero);
    if(!username||!nom||!numero||!password)return res.status(400).json({message:"Fenoy ny saha rehetra."});
    if(username.length<3||username.length>30||!/^[a-zA-Z0-9_.-]+$/.test(username))return res.status(400).json({message:"Anarana fohy loatra na misy tarehintsoratra tsy azo ampiasaina."});
    if(nom.length>100||!validMadagascarNumber(numero))return res.status(400).json({message:"Laharana Madagasikara +261 tsy mety."});
    if(String(password).length<8)return res.status(400).json({message:"Teny miafina: tarehintsoratra 8 farafahakeliny."});
    if(password!==confirmPassword)return res.status(400).json({message:"Tsy mitovy ny teny miafina."});
    if(ageConfirmed!==true||termsAccepted!==true)return res.status(400).json({message:"Tsy maintsy manamarina ny taona sy manaiky ny fepetra ianao."});
    if(await findUserByNumero(numero))return res.status(409).json({message:"Efa misy kaonty mampiasa io laharana io."});
    if((await pool.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1)",[username])).rows.length)return res.status(409).json({message:"Efa misy mampiasa io anarana io."});
    const hash=await bcrypt.hash(password,12),code="ML-MGA-"+crypto.randomBytes(4).toString("hex").toUpperCase();
    const r=await pool.query("INSERT INTO users(username,nom,pays,numero,password,address,age_confirmed,terms_accepted) VALUES($1,$2,$3,$4,$5,$6,TRUE,TRUE) RETURNING id,username,nom,pays,numero,address,balance",[username,nom,pays,numero,hash,code]);
    res.status(201).json({message:"Vita soa aman-tsara ny famoronana kaonty. Afaka miditra ianao.",user:r.rows[0]});
  }catch(e){if(e.code==="23505")return res.status(409).json({message:"Efa misy io laharana na anarana io."});res.status(500).json({message:"Tsy nahomby ny famoronana kaonty."});}
});
app.post("/api/login",async(req,res)=>{try{const {numero,password}=req.body||{};if(!numero||!password)return res.status(400).json({message:"Ampidiro ny laharana sy teny miafina."});const u=await findUserByNumero(numero);if(!u||!(await bcrypt.compare(password,u.password)))return res.status(401).json({message:"Diso ny laharana na teny miafina."});res.json({token:jwt.sign({id:u.id},JWT_SECRET,{expiresIn:"7d"}),user:publicUser(u)});}catch{res.status(500).json({message:"Nisy olana teo amin'ny fidirana."});}});
app.get("/api/me",auth,async(req,res)=>{try{const u=await getUser(req);if(!u)return res.status(404).json({message:"Tsy hita ny kaonty."});res.json({user:publicUser(u)});}catch{res.status(500).json({message:"Tsy afaka maka ny mombamomba ny kaonty."});}});
app.get("/api/wallets",(req,res)=>res.json({wallets}));
app.post("/api/deposit",auth,async(req,res)=>{try{const u=await getUser(req);if(!u)return res.status(404).json({message:"Tsy hita ny kaonty."});const {walletId,amount,reference,proof}=req.body||{},w=wallets.find(x=>x.id===String(walletId||"")),v=Number(amount);if(!w)return res.status(400).json({message:"Safidio ny fomba fametrahana vola."});if(!Number.isSafeInteger(v)||v<MIN_DEPOSIT)return res.status(400).json({message:"500 Ar farafahakeliny ny vola apetraka."});const ref=String(reference||"").trim(),p=String(proof||"").trim();if(!ref)return res.status(400).json({message:"Ilaina ny laharan'ny fanamarinana ny fandoavana."});if(p.length>1400000)return res.status(400).json({message:"Lehibe loatra ny sary porofo."});const r=await pool.query("INSERT INTO deposits(user_id,nom,numero,method,amount,reference,status,date,wallet_id,currency,proof) VALUES($1,$2,$3,$4,$5,$6,'pending',$7,$8,'MGA',$9) RETURNING id",[u.id,u.nom,u.numero,w.network+" ("+w.address+")",v,ref,now(),w.id,p]);res.status(201).json({message:"Voaray ny fangatahana fametrahana vola. Hojeren'ny mpitantana izany.",depositId:r.rows[0].id});}catch{res.status(500).json({message:"Tsy nahomby ny fangatahana fametrahana vola."});}});
app.post("/api/withdraw",auth,async(req,res)=>{
  const c=await pool.connect();try{
    const b=req.body||{},amount=Number(b.amount),method=String(b.method||"").trim().toUpperCase(),destination=String(b.destination||"").trim();
    if(!Number.isSafeInteger(amount)||amount<MIN_WITHDRAW)return res.status(400).json({message:"1 000 Ar farafahakeliny ny vola alaina."});
    if(!["YAS MONEY","ORANGE MONEY","AIRTEL MONEY"].includes(method)||!validMadagascarNumber(normalizeNumero(destination)))return res.status(400).json({message:"Safidio ny YAS MONEY, ORANGE MONEY na AIRTEL MONEY ary ampidiro laharana Malagasy +261 manankery."});
    const mins=madagascarMinutes();if(mins<510||mins>=1080)return res.status(400).json({message:"Azo atao amin'ny 08:30 ka hatramin'ny 18:00 ihany ny fangatahana."});
    await c.query("BEGIN");const u=(await c.query("SELECT * FROM users WHERE id=$1 FOR UPDATE",[req.user.id])).rows[0];if(!u){await c.query("ROLLBACK");return res.status(404).json({message:"Tsy hita ny kaonty."});}
    const recent=await c.query("SELECT id FROM withdrawals WHERE user_id=$1 AND status IN('pending','approved') AND created_at>NOW()-INTERVAL '24 hours' LIMIT 1",[u.id]);if(recent.rows.length){await c.query("ROLLBACK");return res.status(429).json({message:"Indray mandeha ihany no azo mangataka fisintonana ao anatin'ny 24 ora."});}
    if(Number(u.balance)<amount){await c.query("ROLLBACK");return res.status(400).json({message:"Tsy ampy ny vola ao amin'ny kaonty."});}
    const fee=money(amount*WITHDRAW_FEE_RATE),payout=amount-fee;await c.query("UPDATE users SET balance=balance-$1 WHERE id=$2",[amount,u.id]);
    const ins=await c.query("INSERT INTO withdrawals(user_id,nom,numero,amount,fee,payout,method,destination,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending') RETURNING id",[u.id,u.nom,u.numero,amount,fee,payout,method,destination]);await c.query("COMMIT");
    res.status(201).json({message:"Voaray ny fangatahana fisintonana vola.",withdrawal:{id:ins.rows[0].id,amount,fee,payout,status:"pending"}});
  }catch(e){await c.query("ROLLBACK").catch(()=>{});res.status(500).json({message:"Nisy olana tamin'ny fangatahana fisintonana."});}finally{c.release();}
});
app.get("/api/history",auth,async(req,res)=>{try{const [d,w,t]=await Promise.all([pool.query("SELECT id,method,amount,reference,status,currency,date,created_at FROM deposits WHERE user_id=$1 ORDER BY id DESC",[req.user.id]),pool.query("SELECT id,amount,fee,payout,method,destination,status,created_at,processed_at FROM withdrawals WHERE user_id=$1 ORDER BY id DESC",[req.user.id]),pool.query("SELECT id,numbers,category,stake,matched_count,status,prize,round_id,created_at FROM lucky_tickets WHERE user_id=$1 ORDER BY id DESC",[req.user.id])]);res.json({deposits:d.rows.map(x=>({...x,amount:money(x.amount)})),withdrawals:w.rows.map(x=>({...x,amount:money(x.amount),fee:money(x.fee),payout:money(x.payout)})),tickets:t.rows.map(x=>({...x,stake:money(x.stake),prize:money(x.prize)}))});}catch{res.status(500).json({message:"Tsy afaka maka ny tantara."});}});
app.post("/api/support",auth,async(req,res)=>{try{const u=await getUser(req),m=String((req.body||{}).message||"").trim();if(!u)return res.status(404).json({message:"Tsy hita ny kaonty."});if(!m||m.length>5000)return res.status(400).json({message:"Hafatra tsy mety na lava loatra."});await pool.query("INSERT INTO supports(user_id,nom,numero,message,date) VALUES($1,$2,$3,$4,$5)",[u.id,u.nom,u.numero,m,now()]);res.json({message:"Voaray ny hafatrao."});}catch{res.status(500).json({message:"Tsy afaka mandefa hafatra izao."});}});
app.post("/api/change-password",auth,async(req,res)=>{try{const u=await getUser(req),{oldPassword,newPassword}=req.body||{};if(!u)return res.status(404).json({message:"Tsy hita ny kaonty."});if(!oldPassword||!newPassword||String(newPassword).length<8)return res.status(400).json({message:"Ampidiro tsara ny teny miafina; 8 tarehintsoratra farafahakeliny ny vaovao."});if(!(await bcrypt.compare(oldPassword,u.password)))return res.status(400).json({message:"Diso ny teny miafina taloha."});await pool.query("UPDATE users SET password=$1 WHERE id=$2",[await bcrypt.hash(newPassword,12),u.id]);res.json({message:"Voahova soa aman-tsara ny teny miafina."});}catch{res.status(500).json({message:"Tsy nahomby ny fanovana teny miafina."});}});
app.post("/api/lucky/enter",auth,async(req,res)=>{
  const c=await pool.connect();try{
    const b=req.body||{},tickets=b.tickets;if(!Array.isArray(tickets)||tickets.length<2||tickets.length>5)return res.status(400).json({message:"Tapakila 2 farafahakeliny ary 5 farafahabetsany."});
    const table=String(b.table||tickets[0]?.category||"PETIT").toUpperCase();if(!TABLES.includes(table))return res.status(400).json({message:"Tsy mety ny sokajin-dalao."});
    const clean=[];let total=0;for(const t of tickets){const category=String(t.category||table).toUpperCase(),numbers=Array.isArray(t.numbers)?t.numbers.map(Number):[];if(category!==table||numbers.length!==5||numbers.some(n=>!Number.isInteger(n)||n<1||n>30)||new Set(numbers).size!==5)return res.status(400).json({message:"Tapakila tsirairay dia mila isa 5 samihafa, manomboka 1 ka hatramin'ny 30."});total+=PRICES[category];clean.push({category,numbers,stake:PRICES[category]});}
    await c.query("BEGIN");const lock=await c.query("SELECT pg_try_advisory_xact_lock($1) locked",[GAME_LOCK_ID]);if(!lock.rows[0].locked){await c.query("ROLLBACK");return res.status(409).json({message:"Miandrasa kely fa misy fisarihana karakaraina."});}
    const u=(await c.query("SELECT * FROM users WHERE id=$1 FOR UPDATE",[req.user.id])).rows[0];if(!u){await c.query("ROLLBACK");return res.status(404).json({message:"Tsy hita ny kaonty."});}if(Number(u.balance)<total){await c.query("ROLLBACK");return res.status(400).json({message:"Tsy ampy ny vola. Ilaina: "+total+" Ar"});}
    let r=(await c.query("SELECT * FROM game_rounds WHERE table_type=$1 ORDER BY id DESC LIMIT 1 FOR UPDATE",[table])).rows[0];if(!r||r.status==="cancelled"||(r.status==="finished"&&Date.now()-new Date(r.finished_at).getTime()>=FINISHED_DISPLAY_MS))r=await createRoundInTx(c,table);
    if(r.status!=="open"||new Date(r.closes_at).getTime()<=Date.now()){await c.query("ROLLBACK");return res.status(409).json({message:"Efa mandeha ny fisarihana. Miandrasa ny fihodinana manaraka."});}
    const commission=money(total*COMMISSION_RATE),net=total-commission,tirce=money(net*TIRCE_RATE),quinte=net-tirce;
    await c.query("UPDATE users SET balance=balance-$1 WHERE id=$2",[total,u.id]);
    await c.query("UPDATE game_rounds SET total_stake=total_stake+$1,commission=commission+$2,tirce_pool=tirce_pool+$3,quinte_pool=quinte_pool+$4 WHERE id=$5",[total,commission,tirce,quinte,r.id]);
    await c.query("UPDATE platform_wallet SET commission_balance=commission_balance+$1 WHERE id=1",[commission]);
    const saved=[];for(const t of clean){const x=await c.query("INSERT INTO lucky_tickets(user_id,numbers,round_id,category,stake,matched_count,status,prize) VALUES($1,$2,$3,$4,$5,0,'pending',0) RETURNING id,numbers,category,stake,matched_count,status",[u.id,JSON.stringify(t.numbers),r.id,t.category,t.stake]);saved.push(x.rows[0]);}
    await c.query("COMMIT");res.status(201).json({message:"Voaray ny tapakilanao. Mirary soa!",charged:total,commission,roundId:r.id,tickets:saved});
  }catch(e){await c.query("ROLLBACK").catch(()=>{});console.error("FANDRAISANA TAPAKILA:",e);res.status(500).json({message:"Tsy nahomby ny fandraisana tapakila."});}finally{c.release();}
});
app.get("/api/lucky/state",auth,async(req,res)=>{try{const reqTable=String(req.query.table||"PETIT").toUpperCase(),active=TABLES.includes(reqTable)?reqTable:"PETIT",tables=[];let selected=null;for(const t of TABLES){const r=(await pool.query("SELECT * FROM game_rounds WHERE table_type=$1 ORDER BY id DESC LIMIT 1",[t])).rows[0];if(r){tables.push({table:t,price:PRICES[t],id:r.id,status:r.status,closesAt:r.closes_at,drawnNumbers:r.drawn_numbers||[],winnerTicketId:r.winner_ticket_id,prize:money(r.prize),tircePool:money(r.tirce_pool),quintePool:money(r.quinte_pool)});if(t===active)selected=r;}}if(!selected)return res.json({table:active,tables,round:null,drawnNumbers:[],tickets:[]});const ts=await pool.query("SELECT id,numbers,category,stake,matched_count,status,prize FROM lucky_tickets WHERE round_id=$1 AND user_id=$2 ORDER BY id",[selected.id,req.user.id]);res.json({table:active,tables,round:{id:selected.id,table:active,status:selected.status,closesAt:selected.closes_at,drawnNumbers:selected.drawn_numbers||[],winnerTicketId:selected.winner_ticket_id,prize:money(selected.prize),tircePool:money(selected.tirce_pool),quintePool:money(selected.quinte_pool),totalStake:money(selected.total_stake)},drawnNumbers:selected.drawn_numbers||[],tickets:ts.rows.map(x=>({...x,stake:money(x.stake),prize:money(x.prize)}))});}catch{res.status(500).json({message:"Tsy afaka maka ny toetry ny fisarihana."});}});

app.get("/api/admin/members",isAdmin,async(req,res)=>{try{res.json({members:(await pool.query("SELECT id,username,nom,pays,numero,address,balance,created_at FROM users ORDER BY id DESC")).rows});}catch{res.status(500).json({message:"Tsy afaka maka ny mpikambana."});}});
app.get("/api/admin/deposits",isAdmin,async(req,res)=>{try{res.json({deposits:(await pool.query("SELECT d.*,COALESCE(u.address,'') user_address FROM deposits d LEFT JOIN users u ON u.id=d.user_id ORDER BY d.id DESC")).rows});}catch{res.status(500).json({message:"Tsy afaka maka ny fametrahana vola."});}});
app.get("/api/admin/withdrawals",isAdmin,async(req,res)=>{try{res.json({withdrawals:(await pool.query("SELECT w.*,COALESCE(u.address,'') user_address FROM withdrawals w LEFT JOIN users u ON u.id=w.user_id ORDER BY w.id DESC")).rows});}catch{res.status(500).json({message:"Tsy afaka maka ny fisintonana vola."});}});
app.get("/api/admin/support",isAdmin,async(req,res)=>{try{res.json({support:(await pool.query("SELECT s.*,COALESCE(u.address,'') user_address FROM supports s LEFT JOIN users u ON u.id=s.user_id ORDER BY s.id DESC")).rows});}catch{res.status(500).json({message:"Tsy afaka maka ny hafatra."});}});
app.get("/api/admin/stats",isAdmin,async(req,res)=>{try{const [u,p,w,d]=await Promise.all([pool.query("SELECT COUNT(*) total FROM users"),pool.query("SELECT COUNT(*) total FROM deposits WHERE status='pending'"),pool.query("SELECT commission_balance FROM platform_wallet WHERE id=1"),pool.query("SELECT * FROM deposits ORDER BY id DESC LIMIT 20")]);res.json({users:Number(u.rows[0].total),pendingDeposits:Number(p.rows[0].total),commissionBalance:money(w.rows[0]?.commission_balance),transactions:d.rows.map(x=>({id:x.id,type:"deposit",amount:money(x.amount),currency:"MGA",numero:x.numero,proof:x.reference,status:x.status}))});}catch{res.status(500).json({message:"Tsy afaka maka ny antontan'isa."});}});
app.post("/api/admin/validate",isAdmin,async(req,res)=>{const c=await pool.connect();try{const {type,id,action}=req.body||{},rid=Number(id);if(!Number.isInteger(rid)||rid<=0||!["approve","reject"].includes(action)||!["deposit","withdrawal"].includes(type))return res.status(400).json({message:"Tsy mety ny fangatahana."});await c.query("BEGIN");if(type==="deposit"){const d=(await c.query("SELECT * FROM deposits WHERE id=$1 FOR UPDATE",[rid])).rows[0];if(!d){await c.query("ROLLBACK");return res.status(404).json({message:"Tsy hita ny fangatahana."});}if(d.status!=="pending"){await c.query("ROLLBACK");return res.status(409).json({message:"Efa voakarakara io fangatahana io."});}if(action==="approve"){await c.query("UPDATE users SET balance=balance+$1 WHERE id=$2",[d.amount,d.user_id]);await c.query("UPDATE deposits SET status='approved',currency='MGA' WHERE id=$1",[rid]);}else await c.query("UPDATE deposits SET status='rejected' WHERE id=$1",[rid]);await c.query("COMMIT");return res.json({message:action==="approve"?"Nankatoavina ny fametrahana vola.":"Nolavina ny fangatahana."});}
    const w=(await c.query("SELECT * FROM withdrawals WHERE id=$1 FOR UPDATE",[rid])).rows[0];if(!w){await c.query("ROLLBACK");return res.status(404).json({message:"Tsy hita ny fangatahana."});}if(w.status!=="pending"){await c.query("ROLLBACK");return res.status(409).json({message:"Efa voakarakara io fangatahana io."});}if(action==="approve")await c.query("UPDATE withdrawals SET status='approved',processed_at=NOW() WHERE id=$1",[rid]);else{await c.query("UPDATE users SET balance=balance+$1 WHERE id=$2",[w.amount,w.user_id]);await c.query("UPDATE withdrawals SET status='rejected',processed_at=NOW() WHERE id=$1",[rid]);}await c.query("COMMIT");res.json({message:action==="approve"?"Nankatoavina ny fisintonana vola.":"Nolavina ary naverina tao amin'ny kaonty ny vola."});
  }catch(e){await c.query("ROLLBACK").catch(()=>{});res.status(500).json({message:"Nisy olana teo am-panamarinana."});}finally{c.release();}});

app.get("/",(req,res)=>res.sendFile(path.join(__dirname,"index.html")));
app.get("/admin",(req,res)=>res.sendFile(path.join(__dirname,"admin.html")));
app.get("/admin.html",(req,res)=>res.sendFile(path.join(__dirname,"admin.html")));
app.use((req,res)=>req.path.startsWith("/api/")?res.status(404).json({message:"Tsy hita io lalana io."}):res.status(404).send("Tsy hita io pejy io."));
async function startServer(){
  try {
    await initDB();
    await ensureAllTables();
    await setupPool.end();
    app.listen(PORT,()=>console.log("MADA LUCKY LOCAUX mandeha amin'ny seranana "+PORT+" — schema locaux"));
    setInterval(()=>engineStep(),2000);
  } catch(e) {
    console.error("FANOMBOHANA SERVER:",e);
    process.exit(1);
  }
}
startServer();
