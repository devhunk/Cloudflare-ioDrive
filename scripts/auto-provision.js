#!/usr/bin/env node
/**
 * 自动配置 Cloudflare 资源
 * 通过 Cloudflare API 自动创建 R2、D1、Turnstile
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

// Cloudflare API 基础配置
const API_BASE = 'https://api.cloudflare.com/client/v4';

// 供 deploy 步骤读取的配置文件（默认路径，可用 PROVISION_JSON 覆盖）
const DEFAULT_PROVISION_JSON = '/tmp/provision.json';

/**
 * 发送 Cloudflare API 请求
 */
async function cfRequest(method, endpoint, data = null, apiToken, accountId) {
  return new Promise((resolve, reject) => {
    const url = `${API_BASE}${endpoint.replace('{account_id}', accountId)}`;
    const options = {
      method,
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
    };

    const req = https.request(url, options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          if (json.success) {
            resolve(json);
          } else {
            reject(new Error(json.errors?.[0]?.message || 'API request failed'));
          }
        } catch (e) {
          reject(new Error(`Failed to parse response: ${body}`));
        }
      });
    });

    req.on('error', reject);

    if (data) {
      req.write(JSON.stringify(data));
    }

    req.end();
  });
}

/**
 * 创建 R2 存储桶
 */
async function createR2Bucket(apiToken, accountId, bucketName) {
  try {
    const result = await cfRequest(
      'POST',
      '/accounts/{account_id}/r2/buckets',
      { name: bucketName },
      apiToken,
      accountId
    );
    return { success: true, bucket: result.result };
  } catch (error) {
    if (error.message.includes('already exists')) {
      return { success: true, exists: true };
    }
    throw error;
  }
}

/**
 * 创建 D1 数据库
 */
async function createD1Database(apiToken, accountId, dbName) {
  try {
    const result = await cfRequest(
      'POST',
      '/accounts/{account_id}/d1/database',
      { name: dbName },
      apiToken,
      accountId
    );
    return { success: true, database: result.result };
  } catch (error) {
    if (error.message.includes('already exists')) {
      return { success: true, exists: true };
    }
    throw error;
  }
}

/**
 * 创建 Turnstile 站点（Widget）
 * API: POST /accounts/{account_id}/challenges/widgets
 * 失败时直接抛出错误，绝不回退到“始终通过”的测试密钥。
 */
async function createTurnstileSite(apiToken, accountId, domain) {
  const result = await cfRequest(
    'POST',
    '/accounts/{account_id}/challenges/widgets',
    {
      name: `ioDrive-${domain}`,
      domains: [domain],
      mode: 'managed',
    },
    apiToken,
    accountId
  );

  const widget = result.result || {};
  // Cloudflare 返回 sitekey / secret；同时兼容 site_key / secret_key 写法
  const siteKey = widget.sitekey || widget.site_key;
  const secretKey = widget.secret || widget.secret_key;

  if (!siteKey || !secretKey) {
    throw new Error('Turnstile widget 响应缺少 sitekey / secret');
  }

  return { success: true, siteKey, secretKey };
}

/**
 * 生成用于日志展示的脱敏形式（不泄露真实值）
 */
function masked(value, visiblePrefix = 0) {
  if (!value) {
    return '****';
  }
  const prefix = visiblePrefix > 0 ? value.slice(0, visiblePrefix) : '';
  return `${prefix}****`;
}

/**
 * 在 Actions 日志中屏蔽敏感值（::add-mask:: 在 Actions 之外无副作用）
 */
function maskInLogs(values) {
  for (const value of values) {
    console.log(`::add-mask::${value}`);
  }
}

/**
 * 将敏感配置写入 JSON 文件，供后续 deploy 步骤读取
 */
function writeProvisionJson(payload) {
  const jsonPath = process.env.PROVISION_JSON || DEFAULT_PROVISION_JSON;
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return jsonPath;
}

/**
 * 生成随机密钥
 */
function generateSecret(length = 32) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

/**
 * 主函数
 */
async function main() {
  const args = process.argv.slice(2);
  const [apiToken, accountId, domain, workerName] = args;

  if (!apiToken || !accountId || !domain) {
    console.error('Usage: node auto-provision.js <apiToken> <accountId> <domain> [workerName]');
    process.exit(1);
  }

  const bucketName = workerName || 'iodrive';
  const dbName = `${bucketName}-meta`;

  console.log('🚀 开始自动配置 Cloudflare 资源...\n');

  // 1. 创建 R2 存储桶
  console.log('📦 创建 R2 存储桶...');
  try {
    const r2Result = await createR2Bucket(apiToken, accountId, bucketName);
    if (r2Result.exists) {
      console.log(`   ✅ R2 存储桶 "${bucketName}" 已存在`);
    } else {
      console.log(`   ✅ R2 存储桶 "${bucketName}" 创建成功`);
    }
  } catch (error) {
    console.error(`   ❌ R2 存储桶创建失败: ${error.message}`);
    process.exit(1);
  }

  // 2. 创建 D1 数据库
  console.log('🗄️  创建 D1 数据库...');
  try {
    const d1Result = await createD1Database(apiToken, accountId, dbName);
    if (d1Result.exists) {
      console.log(`   ✅ D1 数据库 "${dbName}" 已存在`);
    } else {
      console.log(`   ✅ D1 数据库 "${dbName}" 创建成功`);
    }
  } catch (error) {
    console.error(`   ❌ D1 数据库创建失败: ${error.message}`);
    process.exit(1);
  }

  // 3. 创建 Turnstile 站点（失败即终止，绝不使用测试密钥）
  console.log('🛡️  创建 Turnstile 站点...');
  let turnstileResult;
  try {
    turnstileResult = await createTurnstileSite(apiToken, accountId, domain);
    console.log('   ✅ Turnstile 站点创建成功');
  } catch (error) {
    console.error(`   ❌ Turnstile 站点创建失败: ${error.message}`);
    process.exit(1);
  }

  // 4. 生成安全密钥
  console.log('🔑 生成安全密钥...');
  const adminPass = generateSecret(16);
  const jwtSecret = generateSecret(64);

  console.log('   ✅ 管理员密码已生成');
  console.log('   ✅ JWT Secret 已生成');

  // 5. 获取 D1 数据库 ID（供 deploy 使用的唯一来源）
  const d1DatabaseId = await getD1DatabaseId(apiToken, accountId, dbName);
  if (!d1DatabaseId || d1DatabaseId === 'NOT_FOUND' || d1DatabaseId === 'ERROR') {
    console.error(`   ❌ 无法获取 D1 数据库 ID: ${d1DatabaseId}`);
    process.exit(1);
  }

  const turnstileSiteKey = turnstileResult.siteKey;
  const turnstileSecret = turnstileResult.secretKey;

  // 6. 在日志中屏蔽敏感值。
  // 注意：adminPass 故意不在此处屏蔽——::add-mask:: 在整个 job 内生效且无法撤销，
  // 而是否向部署者显示管理员密码由 workflow 按分支决定（私有仓库可显示），
  // 屏蔽策略属于消费方（workflow），不属于生产方。adminPass 只写入下面的 JSON 文件。
  maskInLogs([d1DatabaseId, turnstileSiteKey, turnstileSecret, jwtSecret]);

  // 7. 敏感值只写入 JSON 文件，供 deploy 步骤读取，绝不打印
  const provisionJsonPath = writeProvisionJson({
    d1DatabaseId,
    turnstileSiteKey,
    turnstileSecret,
    adminPass,
    jwtSecret,
  });

  // 8. 输出脱敏摘要
  console.log('\n📋 配置完成！敏感值已写入 JSON 文件并脱敏，请勿分享：\n');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`R2 存储桶名称:        ${bucketName}`);
  console.log(`D1 数据库名称:        ${dbName}`);
  console.log(`D1 数据库 ID:         ${masked(d1DatabaseId)}`);
  console.log(`Turnstile Site Key:   ${masked(turnstileSiteKey)}`);
  console.log(`Turnstile Secret Key: ${masked(turnstileSecret)}`);
  console.log(`管理员密码:           ${masked(adminPass)}`);
  console.log(`JWT Secret:           ${masked(jwtSecret)}`);
  console.log(`配置文件:             ${provisionJsonPath}`);
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('\n✅ 配置 JSON 已生成，日志中的密钥均已脱敏。');
}

/**
 * 获取 D1 数据库 ID
 */
async function getD1DatabaseId(apiToken, accountId, dbName) {
  try {
    const result = await cfRequest(
      'GET',
      '/accounts/{account_id}/d1/database',
      null,
      apiToken,
      accountId
    );
    const db = result.result.find(d => d.name === dbName);
    return db ? db.id : 'NOT_FOUND';
  } catch (error) {
    return 'ERROR';
  }
}

// 运行主函数
main().catch(error => {
  console.error('❌ 配置失败:', error.message);
  process.exit(1);
});
