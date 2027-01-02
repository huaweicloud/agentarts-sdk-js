# Gateway SDK 使用指南

## 概述

Gateway SDK 提供网关管理功能，支持创建、配置和管理 MCP（Model Context Protocol）网关及其目标。本文档介绍如何使用 Gateway SDK 进行网关的创建、配置和目标管理。

## 环境要求

- Node.js 20 及以上
- 已安装 AgentArts SDK：`pnpm add @huaweicloud/agentarts-sdk`（或 `npm install @huaweicloud/agentarts-sdk`）

## 认证配置

### 华为云 AK/SK 认证

Gateway SDK 使用华为云 AK/SK 进行身份认证。请通过以下方式配置：

**方式一：环境变量配置（推荐）**

```bash
# 设置华为云 AK/SK
export HUAWEICLOUD_SDK_AK="your-access-key"
export HUAWEICLOUD_SDK_SK="your-secret-key"
```

### 获取 AK/SK

1. 登录华为云控制台
2. 进入"我的凭证"页面
3. 在"访问密钥"标签页创建或查看 AK/SK

## 快速开始

### 基本用法示例

> 以下为兼容层 `GatewayClient` 示例；管理面接口的新调用方式见[管理面方法调用](#管理面方法调用)。

```ts
import { GatewayClient } from '@huaweicloud/agentarts-sdk';

// 初始化客户端
const legacyGateway = new GatewayClient();

// 创建网关
const result = await legacyGateway.createGateway({
  name: 'my-gateway',
  description: '我的网关',
  protocolType: 'mcp',
  authorizerType: 'iam',
});

let gatewayId: string | null = null;
if (result.success) {
  gatewayId = result.data.gateway_id;
  console.log(`网关创建成功，ID: ${gatewayId}`);
} else {
  console.log(`创建网关失败: ${result.error}`);
}

// 创建目标
if (gatewayId !== null) {
  const targetResult = await legacyGateway.createGatewayTarget(gatewayId, {
    name: 'my-target',
    description: '我的目标',
    targetConfiguration: {
      mcp_server: {
        endpoint: 'https://example.com/mcp',
        server_type: 'sse',
      },
    },
  });

  if (targetResult.success) {
    const target = targetResult.data.target;
    const targetId = target.target_id;
    console.log(`目标创建成功，ID: ${targetId}`);
  } else {
    console.log(`创建目标失败: ${targetResult.error}`);
  }
}

// 列出网关
const listResult = await legacyGateway.listGateways({});
if (listResult.success) {
  console.log(`总网关数: ${listResult.data.total ?? 0}`);
  for (const gateway of listResult.data.gateways ?? []) {
    console.log(`- ${gateway.name} (ID: ${gateway.gateway_id})`);
  }
}
```

## 管理面方法调用

> **须知**
>
> 为与华为云SDK保持同步更新，管理面方法的调用方式发生变更，需使用请求类构造参数，调用后返回响应数据。原有调用方式暂时保留，后续不再更新，计划下线，建议您尽快完成切换。

网关与网关目标的管理面方法通过`ControlPlaneClient`调用。配置项与异常说明请参见[管理面 API 调用方式说明](management_plane_migration.md)。

**表1** 存量管理面方法对照

| 存量方法（暂时保留） | 新方法（`getClient()`） | 说明 |
| --- | --- | --- |
| `createGateway` | **createCoreGateway** | 创建网关 |
| `listGateways` | **listCoreGateways** | 查询网关列表 |
| `getGateway` | **showCoreGateway** | 获取网关详情 |
| `updateGateway` | **updateCoreGateway** | 更新网关 |
| `deleteGateway` | **deleteCoreGateway** | 删除网关 |
| `createGatewayTarget` | **createCoreGatewayTarget** | 创建网关目标 |
| `listGatewayTargets` | **listCoreGatewayTargets** | 查询网关目标列表 |
| `getGatewayTarget` | **showCoreGatewayTarget** | 获取网关目标详情 |
| `updateGatewayTarget` | **updateCoreGatewayTarget** | 更新网关目标 |
| `deleteGatewayTarget` | **deleteCoreGatewayTarget** | 删除网关目标 |

存量`createGateway`与`createGatewayTarget`会在 SDK 内补默认值并编排 IAM 委托；生成接口直接透传请求体。**等价于存量行为的写法**：

```ts
import { ControlPlaneClient } from '@huaweicloud/agentarts-sdk';
import { IAMClient } from '@huaweicloud/agentarts-sdk/sdk/service';
import {
  CoreGatewayCredentialProviderConfiguration,
  CoreGatewayLogDeliveryConfigurationRequestBody,
  CoreGatewayMcpServerTargetConfiguration,
  CoreGatewayOutboundNetworkConfiguration,
  CoreGatewayTargetConfiguration,
  CreateCoreGatewayRequest,
  CreateCoreGatewayRequestBody,
  CreateCoreGatewayTargetRequest,
  CreateCoreGatewayTargetRequestBody,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

const cp = new ControlPlaneClient({ region: 'cn-southwest-2' });

// 1. 复刻存量 createGateway 的 IAM 委托引导（已存在则忽略 409）
const iam = new IAMClient();
try {
  await iam.createAgencyWithPolicy(
    'AgentArtsCoreGateway',
    JSON.stringify({
      Version: '5.0',
      Statement: [{
        Action: ['sts:agencies:assume'],
        Effect: 'Allow',
        Principal: { Service: ['service.WorkloadSandboxMetadata'] },
      }],
    }),
    'AgentArtsCoreGatewayIdentityAgencyPolicy',
  );
} catch (error) {
  if (!String(error).includes('409')) throw error;
}

// 2. 复刻存量 createGateway 的默认值（name 存量为 gateway-<8位随机串>）
const resp = await cp.getClient().createCoreGateway(
  new CreateCoreGatewayRequest().withBody(
    new CreateCoreGatewayRequestBody()
      .withName('gateway-xxxxxxxx')
      .withProtocolType('mcp')
      .withAuthorizerType('iam')
      .withAgencyName('AgentArtsCoreGateway')
      .withLogDeliveryConfiguration(
        new CoreGatewayLogDeliveryConfigurationRequestBody().withEnabled(false))
      .withOutboundNetworkConfiguration(
        new CoreGatewayOutboundNetworkConfiguration().withNetworkMode('public')),
  ),
);

// 3. 复刻存量 createGatewayTarget 的默认值（name 存量为 target-<8位随机串>）
await cp.getClient().createCoreGatewayTarget(
  new CreateCoreGatewayTargetRequest()
    .withGatewayId((resp as any).gateway_id)
    .withBody(new CreateCoreGatewayTargetRequestBody()
      .withName('target-xxxxxxxx')
      .withTargetConfiguration(new CoreGatewayTargetConfiguration()
        .withMcpServer(new CoreGatewayMcpServerTargetConfiguration()
          .withEndpoint('https://example.com/mcp')
          .withServerType('sse')))
      .withCredentialProviderConfiguration(
        new CoreGatewayCredentialProviderConfiguration().withCredentialProviderType('none'))),
);
```

**表2** 管理面方法请求与响应类

| 新方法 | 请求类 | 响应类 | 参数说明 |
| --- | --- | --- | --- |
| createCoreGateway | CreateCoreGatewayRequest | CreateCoreGatewayResponse | [创建网关](https://support.huaweicloud.com/api-agentarts/CreateCoreGateway.html) |
| updateCoreGateway | UpdateCoreGatewayRequest | UpdateCoreGatewayResponse | [网关](https://support.huaweicloud.com/api-agentarts/agentarts_07_0028.html) |
| deleteCoreGateway | DeleteCoreGatewayRequest | DeleteCoreGatewayResponse | 同上 |
| showCoreGateway | ShowCoreGatewayRequest | ShowCoreGatewayResponse | 同上 |
| listCoreGateways | ListCoreGatewaysRequest | ListCoreGatewaysResponse | 同上 |
| createCoreGatewayTarget | CreateCoreGatewayTargetRequest | CreateCoreGatewayTargetResponse | [创建网关目标](https://support.huaweicloud.com/api-agentarts/CreateCoreGatewayTarget.html) |
| updateCoreGatewayTarget | UpdateCoreGatewayTargetRequest | UpdateCoreGatewayTargetResponse | [网关](https://support.huaweicloud.com/api-agentarts/agentarts_07_0028.html) |
| deleteCoreGatewayTarget | DeleteCoreGatewayTargetRequest | DeleteCoreGatewayTargetResponse | 同上 |
| showCoreGatewayTarget | ShowCoreGatewayTargetRequest | ShowCoreGatewayTargetResponse | 同上 |
| listCoreGatewayTargets | ListCoreGatewayTargetsRequest | ListCoreGatewayTargetsResponse | 同上 |

字段说明、是否必选、取值范围请参见[API参考](https://support.huaweicloud.com/api-agentarts/agentarts_07_0028.html)中对应接口页。请求类通过`withXxx(...)`链式设置参数；返回对象为服务端 JSON 普通对象（snake_case），必要时按需类型断言。网关与目标 ID 均为字符串。

> 存量 `updateGateway` 与 `updateGatewayTarget` 会校验至少提供一个可更新字段；新接口不做客户端校验，请自行保证请求体非空。

**创建网关**

```ts
import { ControlPlaneClient } from '@huaweicloud/agentarts-sdk';
import {
  CreateCoreGatewayRequest,
  CreateCoreGatewayRequestBody,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

const cp = new ControlPlaneClient({ region: 'cn-southwest-2' });
const managementClient = cp.getClient();

const resp = await managementClient.createCoreGateway(
  new CreateCoreGatewayRequest().withBody(
    new CreateCoreGatewayRequestBody()
      .withName('my-gateway')
      .withDescription('我的网关')
      .withProtocolType('mcp')
      .withAuthorizerType('iam'),
  ),
);
const gatewayId = (resp as any).gateway_id as string;
console.log(gatewayId);
```

如需指定 IAM 委托，追加`.withAgencyName('your_agency_name')`。

**查询网关列表**

```ts
import { ListCoreGatewaysRequest } from '@huaweicloud/huaweicloud-sdk-agentarts';

const resp = await managementClient.listCoreGateways(new ListCoreGatewaysRequest().withLimit(10));
console.log(resp.total);
for (const gateway of resp.gateways ?? []) {
  console.log((gateway as any).gateway_id, gateway.name);
}
```

**获取详情、更新与删除**

```ts
import {
  DeleteCoreGatewayRequest,
  ShowCoreGatewayRequest,
  UpdateCoreGatewayRequest,
  UpdateCoreGatewayRequestBody,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

const detail = await managementClient.showCoreGateway(
  new ShowCoreGatewayRequest().withGatewayId(gatewayId),
);
console.log((detail as any).status, (detail as any).authorizer_type);

await managementClient.updateCoreGateway(
  new UpdateCoreGatewayRequest()
    .withGatewayId(gatewayId)
    .withBody(new UpdateCoreGatewayRequestBody().withDescription('updated description')),
);

await managementClient.deleteCoreGateway(
  new DeleteCoreGatewayRequest().withGatewayId(gatewayId),
);
```

**创建网关目标**

```ts
import {
  CoreGatewayMcpServerTargetConfiguration,
  CoreGatewayTargetConfiguration,
  CreateCoreGatewayTargetRequest,
  CreateCoreGatewayTargetRequestBody,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

const resp = await managementClient.createCoreGatewayTarget(
  new CreateCoreGatewayTargetRequest()
    .withGatewayId(gatewayId)
    .withBody(new CreateCoreGatewayTargetRequestBody()
      .withName('my-target')
      .withTargetConfiguration(new CoreGatewayTargetConfiguration()
        .withMcpServer(new CoreGatewayMcpServerTargetConfiguration()
          .withEndpoint('https://example.com/mcp')
          .withServerType('sse')))),
);
const targetId = (resp as any).target?.target_id as string;
```

**查询、更新与删除网关目标**

```ts
import {
  DeleteCoreGatewayTargetRequest,
  ListCoreGatewayTargetsRequest,
  ShowCoreGatewayTargetRequest,
  UpdateCoreGatewayTargetRequest,
  UpdateCoreGatewayTargetRequestBody,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

const targets = await managementClient.listCoreGatewayTargets(
  new ListCoreGatewayTargetsRequest().withGatewayId(gatewayId).withLimit(10),
);
console.log(targets.total);
for (const target of targets.targets ?? []) {
  console.log((target as any).target_id, target.name);
}

await managementClient.showCoreGatewayTarget(
  new ShowCoreGatewayTargetRequest().withGatewayId(gatewayId).withTargetId(targetId),
);

await managementClient.updateCoreGatewayTarget(
  new UpdateCoreGatewayTargetRequest()
    .withGatewayId(gatewayId)
    .withTargetId(targetId)
    .withBody(new UpdateCoreGatewayTargetRequestBody()
      .withDescription('updated target description')),
);

await managementClient.deleteCoreGatewayTarget(
  new DeleteCoreGatewayTargetRequest().withGatewayId(gatewayId).withTargetId(targetId),
);
```

网关会话、工具调用等数据面方法的调用方式不变，无需修改。

## API 参考

### GatewayClient 类

> `GatewayClient` 为存量管理面封装，后续不再更新，计划下线；新的调用方式见[管理面方法调用](#管理面方法调用)。

#### 初始化

```ts
new GatewayClient(verifySsl: boolean = true)
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| verifySsl | boolean | 否 | true | 是否验证 SSL 证书 |

**默认行为**：
- 默认启用 SSL 验证（verifySsl = true）

### 网关管理方法

#### createGateway

创建新的网关。

```ts
createGateway(options: CreateGatewayOptions = {}): Promise<RequestResult>
// CreateGatewayOptions = {
//   name?, description?, protocolType?, authorizerType?, agencyName?,
//   authorizerConfiguration?, protocolConfiguration?, logDeliveryConfiguration?,
//   outboundNetworkConfiguration?, tags?
// }
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| name | string | 否 | gateway-{random} | 网关名称 |
| description | string | 否 | undefined | 网关描述 |
| protocolType | string | 否 | mcp | 协议类型 |
| authorizerType | string | 否 | iam | 授权器类型（custom_jwt/iam/api_key） |
| agencyName | string | 否 | undefined | 代理名称。未提供时自动创建名为 AgentArtsCoreGateway 的代理 |
| authorizerConfiguration | object | 否 | undefined | 授权器配置 |
| protocolConfiguration | object | 否 | undefined | 协议配置，如 `{ mcp: { search_configuration: {...} } }` |
| logDeliveryConfiguration | object | 否 | `{ enabled: false }` | 日志投递配置 |
| outboundNetworkConfiguration | object | 否 | `{ network_mode: 'public' }` | 出站网络配置 |
| tags | Array<{key, value}> | 否 | undefined | 资源标签列表 |

**返回值**：`RequestResult` 对象

**异常**：`Error` - 如果代理创建失败且未提供 agencyName

#### updateGateway

更新现有的网关。

```ts
updateGateway(gatewayId: string, options: UpdateGatewayOptions): Promise<RequestResult>
// UpdateGatewayOptions = { description?, protocolConfiguration?, logDeliveryConfiguration?, tags? }
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| gatewayId | string | 是 | - | 网关 ID |
| description | string | 否 | undefined | 网关描述 |
| protocolConfiguration | object | 否 | undefined | 协议配置 |
| logDeliveryConfiguration | object | 否 | undefined | 日志投递配置 |
| tags | Array<{key, value}> | 否 | undefined | 资源标签列表 |

**返回值**：`RequestResult` 对象

**异常**：`Error` - 如果所有可选参数均未提供

#### deleteGateway

删除网关。

```ts
deleteGateway(gatewayId: string): Promise<RequestResult>
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| gatewayId | string | 是 | - | 网关 ID |

**返回值**：`RequestResult` 对象

#### getGateway

获取网关的详细信息。

```ts
getGateway(gatewayId: string): Promise<RequestResult>
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| gatewayId | string | 是 | - | 网关 ID |

**返回值**：`RequestResult` 对象

#### listGateways

列出网关，可选择过滤条件。

```ts
listGateways(options: ListGatewaysOptions = {}): Promise<RequestResult>
// ListGatewaysOptions = {
//   name?, status?, gatewayId?, tagKeyExists?, tagKeyMatches?, tagValueMatches?,
//   tagMatchPolicy?, limit?, offset?
// }
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| name | string | 否 | undefined | 网关名称过滤器 |
| status | string | 否 | undefined | 网关状态过滤器 |
| gatewayId | string | 否 | undefined | 网关 ID 过滤器 |
| tagKeyExists | string[] | 否 | undefined | 按标签键存在过滤 |
| tagKeyMatches | string[] | 否 | undefined | 按标签键值对过滤（键） |
| tagValueMatches | string[] | 否 | undefined | 按标签键值对过滤（值） |
| tagMatchPolicy | string | 否 | undefined | 标签匹配模式（ALL/ANY） |
| limit | number | 否 | undefined | 结果的最大数量（1-100） |
| offset | number | 否 | undefined | 分页偏移量 |

**返回值**：`RequestResult` 对象

### 目标管理方法

#### createGatewayTarget

创建新的网关目标。

```ts
createGatewayTarget(gatewayId: string, options: CreateGatewayTargetOptions = {}): Promise<RequestResult>
// options = { name?, description?, targetConfiguration?, credentialProviderConfiguration? }
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| gatewayId | string | 是 | - | 网关 ID |
| name | string | 否 | target-{random} | 目标名称 |
| description | string | 否 | undefined | 目标描述 |
| targetConfiguration | object | 否 | undefined | 目标配置 |
| credentialProviderConfiguration | object | 否 | `{ credential_provider_type: 'none' }` | 凭证提供者配置 |

**返回值**：`RequestResult` 对象

#### updateGatewayTarget

更新现有的网关目标。

```ts
updateGatewayTarget(gatewayId: string, targetId: string, options: UpdateGatewayTargetOptions): Promise<RequestResult>
// options = { name?, description?, targetConfiguration?, credentialProviderConfiguration? }
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| gatewayId | string | 是 | - | 网关 ID |
| targetId | string | 是 | - | 目标 ID |
| name | string | 否 | undefined | 目标名称 |
| description | string | 否 | undefined | 目标描述 |
| targetConfiguration | object | 否 | undefined | 目标配置 |
| credentialProviderConfiguration | object | 否 | undefined | 凭证提供者配置 |

**返回值**：`RequestResult` 对象

**异常**：`Error` - 如果所有可选参数均未提供

#### deleteGatewayTarget

删除网关目标。

```ts
deleteGatewayTarget(gatewayId: string, targetId: string): Promise<RequestResult>
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| gatewayId | string | 是 | - | 网关 ID |
| targetId | string | 是 | - | 目标 ID |

**返回值**：`RequestResult` 对象

#### getGatewayTarget

获取网关目标的详细信息。

```ts
getGatewayTarget(gatewayId: string, targetId: string): Promise<RequestResult>
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| gatewayId | string | 是 | - | 网关 ID |
| targetId | string | 是 | - | 目标 ID |

**返回值**：`RequestResult` 对象

#### listGatewayTargets

列出网关目标，支持分页。

```ts
listGatewayTargets(gatewayId: string, options: ListGatewayTargetsOptions = {}): Promise<RequestResult>
// options = { limit?, offset? }
```

**参数说明**：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| gatewayId | string | 是 | - | 网关 ID |
| limit | number | 否 | undefined | 结果的最大数量 |
| offset | number | 否 | undefined | 分页偏移量 |

**返回值**：`RequestResult` 对象

## 返回类型说明

### RequestResult

所有方法返回的 `RequestResult` 对象具有以下属性：

| 属性 | 类型 | 说明 |
|------|------|------|
| success | boolean | 表示请求是否成功 |
| data | any | 响应数据（对象或数组） |
| error | string \| null | 如果请求失败，则为错误消息 |
| statusCode | number | HTTP 状态码 |
| headers | object | 响应头 |
| streaming | boolean | 是否为流式响应；流式时可用 `await result.iterLines()` / `iterBytes()` |

## 错误处理

```ts
import { GatewayClient } from '@huaweicloud/agentarts-sdk';
import { getLogger } from '@huaweicloud/agentarts-sdk/sdk/utils/logging';

const logger = getLogger('gateway-example');

try {
  const legacyGateway = new GatewayClient();
  const result = await legacyGateway.createGateway({ name: 'my-gateway' });

  if (!result.success) {
    logger.error(`创建网关失败: ${result.error}`);
  }
} catch (e) {
  // 参数验证错误或网络、认证等系统错误
  logger.error(`系统错误: ${(e as Error).message}`);
}
```

## 最佳实践

### 1. 认证信息管理

- 使用环境变量存储 AK/SK，避免硬编码
- 生产环境建议使用密钥管理服务
- 定期轮换访问密钥

### 2. 网关命名规范

- 使用有意义的网关名称，便于识别和管理
- 建议使用格式：`{project}-{environment}-{function}`
- 例如：`myapp-prod-api-gateway`

### 3. 授权器配置

- IAM 授权器：适合华为云内部服务调用
- API Key 授权器：适合外部系统集成
- Custom JWT 授权器：适合自定义认证场景

### 4. 网络配置

- 公网模式：适合公网访问场景
- VPC 内网模式：适合内部服务调用，安全性更高

### 5. 资源管理

- 及时清理不再使用的网关和目标
- 使用标签进行资源分类和管理
- 定期检查网关状态和配置

## 常见问题

### Q1: 创建网关时提示代理创建失败？

**原因**：系统自动创建代理失败，可能是权限不足。

**解决方案**：
1. 检查 AK/SK 是否有 IAM 权限
2. 手动创建代理并提供 `agencyName` 参数

### Q2: 更新网关时提示参数错误？

**原因**：未提供任何更新参数。

**解决方案**：
确保至少提供一个更新参数（description 等）。

### Q3: 如何选择授权器类型？

根据使用场景选择：
- **iam**：华为云内部服务调用
- **api_key**：外部系统集成，简单易用
- **custom_jwt**：需要自定义认证逻辑

### Q4: 网关创建后无法访问？

**检查项**：
1. 网关状态是否为 running
2. 网络配置是否正确
3. 目标配置是否正确
4. 认证信息是否有效

### Q5: 如何删除网关？

删除网关前确保：
1. 网关下没有正在运行的任务
2. 先删除所有关联的目标
3. 使用 `deleteGateway` 方法删除
