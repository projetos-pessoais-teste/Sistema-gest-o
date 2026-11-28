// ROBÔ: roda a cada 5 min no GitHub Actions. Lê o Mercado Livre, grava no Firebase e manda alerta no celular.
import admin from 'firebase-admin';
const { FIREBASE_SERVICE_ACCOUNT, ML_CLIENT_ID, ML_CLIENT_SECRET, NTFY_TOPIC } = process.env; // <- vêm dos "Secrets" do GitHub
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const API = 'https://api.mercadolibre.com';

// 1) Token: o refresh_token do ML MUDA a cada uso, por isso fica guardado no Firebase (coleção "segredos", doc "ml").
//    Crie esse doc UMA vez à mão com: refresh_token e seller_id (guia, passo 5).
const segRef = db.doc('segredos/ml');
const seg = (await segRef.get()).data();
const tk = await (await fetch(`${API}/oauth/token`, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'refresh_token', client_id: ML_CLIENT_ID, client_secret: ML_CLIENT_SECRET, refresh_token: seg.refresh_token })
})).json();
if (!tk.access_token) throw new Error('Token falhou: ' + JSON.stringify(tk));
await segRef.update({ refresh_token: tk.refresh_token });
const get = async (p, h = {}) => { const r = await fetch(API + p, { headers: { Authorization: 'Bearer ' + tk.access_token, ...h } }); return r.ok ? r.json() : null; };
const SELLER = seg.seller_id;

// 2) ALERTAS — você escolhe os canais no secret CANAIS (ex: "ntfy,telegram,whatsapp")
//    ntfy     = ALARME: prioridade máxima, toca e vibra com a tela bloqueada (app ntfy no celular)
//    telegram = mensagem no Telegram (bot próprio)
//    whatsapp = mensagem no WhatsApp (CallMeBot, grátis, só para o seu número)
const { TELEGRAM_TOKEN, TELEGRAM_CHAT_ID, WHATSAPP_PHONE, WHATSAPP_APIKEY } = process.env;
const CANAIS = (process.env.CANAIS || 'ntfy,telegram').split(',').map(x => x.trim());
const mlRef = db.doc('dados/ml');
const antigo = (await mlRef.get()).data() || {};
const avisados = new Set(antigo.avisados || []);
const enviar = {
  ntfy: (t, x, urgente) => fetch('https://ntfy.sh/' + NTFY_TOPIC, { method: 'POST', body: x,
    headers: { Title: encodeURIComponent(t), Priority: urgente ? '5' : '4', Tags: urgente ? 'rotating_light,alarm_clock' : 'bell' } }),
  telegram: (t, x) => fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: `${t}\n${x}` }) }),
  whatsapp: (t, x) => fetch(`https://api.callmebot.com/whatsapp.php?phone=${WHATSAPP_PHONE}&apikey=${WHATSAPP_APIKEY}&text=${encodeURIComponent(t + '\n' + x)}`),
};
// chave = identifica o aviso para não repetir; urgente = alarme forte
const alertar = async (chave, titulo, texto, urgente = false) => {
  if (avisados.has(chave)) return; avisados.add(chave);
  for (const c of CANAIS) { try { await enviar[c]?.(titulo, texto, urgente); } catch (e) { console.log('falha em', c, e.message); } }
};

// 3) MENSAGENS PÓS-VENDA sem resposta (prazo de 1h)
const mensagens = [];
const unread = await get(`/messages/unread?role=seller&tag=post_sale`); // ⚠ confira na doc: developers.mercadolivre.com.br → Mensagens
for (const u of unread?.results || []) {
  const pack = u.resource.split('/')[2];
  const conv = await get(`/messages/packs/${pack}/sellers/${SELLER}?tag=post_sale&mark_as_read=false`);
  const ultima = (conv?.messages || []).filter(m => m.from?.user_id != SELLER).sort((a, b) => new Date(b.date_received) - new Date(a.date_received))[0];
  if (!ultima) continue;
  const desde = antigo.mensagens?.find(m => m.id == pack)?.desde || ultima.date_received;
  const min = (Date.now() - new Date(desde)) / 60000;
  mensagens.push({ id: pack, cliente: String(ultima.from?.user_id), item: 'Pedido/pack ' + pack, desde });
  await alertar('msg:' + pack + ':novo', '💬 Cliente mandou mensagem', 'Responda em até 1 hora!', true);
  if (min >= 30) await alertar('msg:' + pack + ':30', '⏰ 30 min sem responder', 'Faltam 30 min do prazo!', true);
  // a partir de 40 min o alarme TOCA DE NOVO a cada 5 min (a chave muda a cada rodada) até você responder
  if (min >= 40) await alertar('msg:' + pack + ':rep' + Math.floor(min / 5), '🚨 RESPONDA AGORA', `Faltam ${Math.max(0, Math.round(60 - min))} min!`, true);
}

// 4) PEDIDOS → entregas, cancelamentos, vendas novas
const ord = await get(`/orders/search?seller=${SELLER}&sort=date_desc&limit=50`);
const entregas = [], cancelados = [], pedidos = [];
for (const o of ord?.results || []) {
  const it = o.order_items?.[0];
  if (o.status === 'cancelled') {
    // ⚠ o campo do motivo varia; confira o JSON real de um pedido cancelado seu
    const motivo = o.cancel_detail?.description || o.cancel_detail?.reason || o.status_detail || 'não informado';
    cancelados.push({ pedido: String(o.id), item: it?.item?.title, motivo, data: o.last_updated || o.date_created });
    await alertar('canc:' + o.id, '❌ Pedido cancelado', `${it?.item?.title} — ${motivo}`, true);
    continue;
  }
  pedidos.push({ id: String(o.id), itemId: it?.item?.id, titulo: it?.item?.title, qtd: it?.quantity });
  if (!o.shipping?.id) continue;
  const s = await get(`/shipments/${o.shipping.id}`, { 'x-format-new': 'true' });
  if (s?.status !== 'ready_to_ship') continue; // só o que ainda precisa ser despachado
  const lt = await get(`/shipments/${o.shipping.id}/lead_time`);
  const limite = lt?.estimated_handling_limit?.date || s.lead_time?.estimated_handling_limit?.date;
  if (!limite) continue;
  entregas.push({ pedido: String(o.id), cliente: o.buyer?.nickname, item: it?.item?.title, qtd: it?.quantity, limite,
    unidade: s.logistic_type + ' — ' + (s.sender_address?.address_line || '') }); // ⚠ "unidade": ajuste conforme seu tipo de envio
  if (new Date(limite) - Date.now() < 3 * 3600000) await alertar('ent:' + o.id, '📦 Despachar em breve', `${it?.item?.title} até ${new Date(limite).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`);
}

// 5) DEVOLUÇÕES / reclamações abertas
const cl = await get(`/post-purchase/v1/claims/search?status=opened&players.role=respondent&players.user_id=${SELLER}`);
const devolucoes = (cl?.data || []).map(c => ({ id: c.id, item: 'Pedido ' + c.resource_id, status: c.stage, motivo: c.reason_id }));
for (const d of devolucoes) await alertar('dev:' + d.id, '↩️ Devolução/reclamação', `${d.item} — ${d.motivo}`);

await mlRef.set({ atualizado: new Date().toISOString(), mensagens, entregas, cancelados, devolucoes, pedidos, avisados: [...avisados].slice(-300) });
console.log('ok', { mensagens: mensagens.length, entregas: entregas.length });
