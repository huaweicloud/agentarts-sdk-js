# 模型供应商管理

本文介绍模型提供商、模型服务、模型代理与配额的管理面调用方式；存量 `CustomModelProviderClient` 兼容层见文末。

> **客户端定位**：管理面（模型提供商、模型服务、模型代理、配额）统一通过 `ControlPlaneClient` 调用上游生成 SDK；下文 `CustomModelProviderClient` 为存量兼容层，后续不再更新，计划下线。

## 管理面方法调用（ControlPlaneClient）

```ts
import { ControlPlaneClient } from '@huaweicloud/agentarts-sdk';

const cp = new ControlPlaneClient({ region: 'cn-southwest-2' });
const managementClient = cp.getClient();
```

生成方法均为异步（Promise），请求/响应类从`@huaweicloud/huaweicloud-sdk-agentarts`导入；返回对象为服务端 JSON 普通对象（snake_case），必要时按需类型断言。

**表1** 存量方法对照

| 存量方法（暂时保留） | 新方法（`getClient()`） |
| --- | --- |
| createModelProvider | **createCustomModelProvider** |
| updateModelProvider | **updateCustomModelProvider** |
| deleteModelProvider | **deleteCustomModelProvider** |
| getModelProvider | **showCustomModelProvider** |
| listModelProviders | **listCustomModelProviders** |
| createModel | **createCustomModelProviderModel** |
| updateModel | **updateCustomModelProviderModel** |
| deleteModel | **deleteCustomModelProviderModel** |
| getModel | **showCustomModelProviderModel** |
| listModels | **listCustomModelProviderModels** |
| createModelProxy | **createModelProxy**（行为差异见下） |
| updateModelProxy | **updateModelProxy** |
| batchDisassociateModelProxies | **batchDisassociateModelProxies** |
| listModelManagementQuotas | **listModelManagementQuotas** |

**表2** 主要请求与响应类

| 新方法 | 请求类 | 响应类 |
| --- | --- | --- |
| createCustomModelProvider | CreateCustomModelProviderRequest | CreateCustomModelProviderResponse |
| listCustomModelProviders | ListCustomModelProvidersRequest | ListCustomModelProvidersResponse |
| createCustomModelProviderModel | CreateCustomModelProviderModelRequest | CreateCustomModelProviderModelResponse |
| listCustomModelProviderModels | ListCustomModelProviderModelsRequest | ListCustomModelProviderModelsResponse |
| createModelProxy | CreateModelProxyRequest | CreateModelProxyResponse |
| updateModelProxy | UpdateModelProxyRequest | UpdateModelProxyResponse |
| listModelManagementQuotas | ListModelManagementQuotasRequest | ListModelManagementQuotasResponse |

标签管理方法（`batchCreateCustomModelProviderTags` 等）同样可从 `getClient()` 直接调用。

**完整示例**

```ts
import {
  CreateCustomModelProviderModelRequest,
  CreateCustomModelProviderModelRequestBody,
  CreateCustomModelProviderRequest,
  CreateCustomModelProviderRequestBody,
  CreateModelProxyRequest,
  CreateModelProxyRequestBody,
  ListCustomModelProviderModelsRequest,
  ListCustomModelProvidersRequest,
  ListModelManagementQuotasRequest,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

// 创建模型提供商
const provider = await managementClient.createCustomModelProvider(
  new CreateCustomModelProviderRequest().withBody(
    new CreateCustomModelProviderRequestBody()
      .withName('my-provider')
      .withBaseUrl('https://example.com/v1')
      .withDescription('我的模型提供商'),
  ),
);
const providerId = (provider as any).id as string;

// 创建模型服务
const model = await managementClient.createCustomModelProviderModel(
  new CreateCustomModelProviderModelRequest()
    .withCustomModelProviderId(providerId)
    .withBody(new CreateCustomModelProviderModelRequestBody()
      .withModel('qwen2.5-72b')
      .withModelServiceName('my-model')
      .withType(['completions'])
      .withProtocol('openai')
      .withDescription('我的模型服务')),
);
console.log((model as any).id);

// 创建模型代理
const proxy = await managementClient.createModelProxy(
  new CreateModelProxyRequest().withBody(
    new CreateModelProxyRequestBody()
      .withCustomModelProviderId(providerId)
      .withName('my-proxy')
      .withAgencyName('AgentArtsCoreGateway'),
  ),
);
console.log((proxy as any).gateway_id);

// 查询列表与配额
const providers = await managementClient.listCustomModelProviders(
  new ListCustomModelProvidersRequest().withLimit(10),
);
const models = await managementClient.listCustomModelProviderModels(
  new ListCustomModelProviderModelsRequest().withCustomModelProviderId(providerId).withLimit(10),
);
await managementClient.listModelManagementQuotas(new ListModelManagementQuotasRequest());
console.log((providers as any).total, (models as any).total);
```

> **与存量 createModelProxy 的行为差异**：存量未传 `name` 时默认 `model-proxy-<8位随机串>`，`inboundAuthorizerType` 默认 `iam`，未传 `agencyName` 时自动创建/复用 IAM 委托 `AgentArtsCoreGateway` 并挂载 `AgentArtsCoreGatewayIdentityAgencyPolicy`；生成接口直接透传请求体，不补这些默认值。**等价于存量行为的写法**：

```ts
import { IAMClient } from '@huaweicloud/agentarts-sdk/sdk/service';

// 1. 复刻存量委托引导（已存在则忽略 409）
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

// 2. 复刻存量 createModelProxy 的默认值
const proxy = await managementClient.createModelProxy(
  new CreateModelProxyRequest().withBody(
    new CreateModelProxyRequestBody()
      .withCustomModelProviderId('<provider-id>')
      .withName('model-proxy-xxxxxxxx')       // 存量默认 model-proxy-<8位随机串>
      .withInboundAuthorizerType('iam')       // 存量默认 iam
      .withAgencyName('AgentArtsCoreGateway'),
  ),
);
console.log((proxy as any).gateway_id);
```

## 存量 CustomModelProviderClient（兼容层）

`CustomModelProviderClient` 使用项目现有的 `BaseHTTPClient` 与 `IAMClient`，提供供应商、模型、代理及配额管理。方法参数使用 camelCase，请求字段按 API 使用 snake_case；仅省略 null/undefined，保留空字符串、空数组和 0。

```ts
import { CustomModelProviderClient } from '@huaweicloud/agentarts-sdk';
const legacyModelProvider = new CustomModelProviderClient();
const providers = await legacyModelProvider.listModelProviders({ limit: 10, offset: 0 });
if (!providers.success) throw new Error(String(providers.error));
```

创建模型代理时可显式指定已有委托：

```ts
await legacyModelProvider.createModelProxy({
  customModelProviderId: '<provider-id>',
  agencyName: 'AgentArtsGatewayAgency',
  agentGatewayId: '<ingress-id>',
  inboundAuthorizerType: 'iam',
});
```

省略委托时遵循 Python 默认逻辑，准备 `AgentArtsCoreGateway` 和对应身份策略。管理接口成功表示资源配置成功，不代表后端推理或所有网络/鉴权组合已经验证。

公开方法：create/update/delete/get/listModelProvider(s)、create/update/delete/get/listModel(s)、createModelProxy、updateModelProxy、batchDisassociateModelProxies、listModelManagementQuotas。更新方法没有有效字段时会在发起请求之前抛出错误。模型代理更新目前支持 tags。

返回项目现有 `RequestResult`，调用方检查 success、statusCode、data、error；本模块不引入第二套签名或流式 HTTP 实现。

批量解绑同样使用 camelCase 入参，SDK 会转换每个数组元素的请求字段：

```ts
await legacyModelProvider.batchDisassociateModelProxies([
  { customModelProviderId: '<provider-id>', gatewayId: '<proxy-id>' },
]);
```

委托已存在的冲突由 `IAMClient` 处理；如果该辅助方法仍抛出异常，模型客户端保留原始 `cause` 并停止创建代理。
