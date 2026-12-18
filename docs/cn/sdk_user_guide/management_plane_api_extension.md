# 如何新增和调用管理面 API

管理面 API（创建、查询、更新、删除云上资源的接口）由华为云SDK包`@huaweicloud/huaweicloud-sdk-agentarts`提供。AgentArts SDK 通过`ControlPlaneClient`开放该包的客户端，包中的管理面方法均可直接调用。本文介绍如何调用管理面方法、如何获取新发布的管理面 API，以及如何查询可用方法与字段。

智能体调用、流式输出、文件上传下载等数据面接口的调用方式不变，请参见各服务使用指导。

> **客户端定位**：管理面统一使用 `ControlPlaneClient`；`RuntimeClient`、Memory 相关客户端、代码解释器客户端等为数据面客户端，不用于管理面。`GatewayClient`等管理面旧封装保留为兼容层，后续不再更新，计划下线。

> **须知**
>
> 为与华为云SDK保持同步更新，管理面方法的调用方式发生变更，需使用请求类构造参数，调用后返回响应数据。原有调用方式暂时保留，后续不再更新，计划下线，建议您尽快完成切换。

## 调用管理面方法

调用分为三步：构造客户端、构造请求类并发起调用、读取响应数据。

### 1. 构造客户端

```ts
import { ControlPlaneClient } from '@huaweicloud/agentarts-sdk';

// 完整凭据链：环境变量 → profile 文件 → 实例元数据
const cp = await ControlPlaneClient.create({ region: 'cn-southwest-2' });
```

`new ControlPlaneClient(options)` 仍可用于显式传入凭据或仅使用 AK/SK 环境变量；需要临时凭证（security token）、IdP 或 profile/元数据凭据时，请使用 `ControlPlaneClient.create()`。

区域与访问密钥的配置方式与原有方式一致，详见[环境变量配置](environment_variables.md)。`ignoreSslVerification`、`timeoutSeconds`、`retryTimes`等构造参数与异常说明请参见[管理面 API 调用方式说明](management_plane_migration.md)。

### 2. 构造请求类并发起调用

请求类从`@huaweicloud/huaweicloud-sdk-agentarts`导入，通过`cp.getClient()`发起调用；生成方法均为异步（Promise）：

```ts
import { ControlPlaneClient } from '@huaweicloud/agentarts-sdk';
import { ListCoreCodeInterpretersRequest } from '@huaweicloud/huaweicloud-sdk-agentarts';

const cp = new ControlPlaneClient({ region: 'cn-southwest-2' });
const resp = await cp.getClient().listCoreCodeInterpreters(
  new ListCoreCodeInterpretersRequest().withLimit(10),
);
```

请求参数通过`withXxx(...)`链式设置，或使用构造函数与字段 setter。需要统一重试与失败诊断日志时使用`cp.invoke(operation, fn)`：

```ts
const resp = await cp.invoke('ListCoreCodeInterpreters', () =>
  cp.getClient().listCoreCodeInterpreters(new ListCoreCodeInterpretersRequest().withLimit(10)),
);
```

### 3. 读取响应数据

生成客户端返回服务端 JSON 的普通对象，字段名为线上 snake_case 名称；TypeScript 类型声明可用于参数提示，字段读取以服务端返回为准，必要时按需类型断言：

```ts
console.log((resp as any).total_count);
for (const item of resp.items ?? []) {
  console.log(item.id, item.name);
}
```

响应对象另带`httpStatusCode`等元数据字段。

## 获取新发布的管理面 API

管理面方法及其请求类、响应类均由`@huaweicloud/huaweicloud-sdk-agentarts`包提供。**使用新发布的管理面 API，只需升级该依赖的版本，无需修改 AgentArts SDK 代码**：华为云发布新的管理面 API 并推出对应的`@huaweicloud/huaweicloud-sdk-agentarts`版本后，升级依赖即可导入相应的请求类，通过`ControlPlaneClient`直接调用。

某个 API 是否可用，取决于您环境中安装的`@huaweicloud/huaweicloud-sdk-agentarts`版本：已安装的版本包含该 API 即可使用；尚未包含时，请升级到包含该 API 的版本。

### 升级依赖

使用 npm：

```bash
npm install @huaweicloud/huaweicloud-sdk-agentarts@latest
```

使用 pnpm：

```bash
pnpm add @huaweicloud/huaweicloud-sdk-agentarts@latest
```

### 确认已安装的版本

```bash
npm ls @huaweicloud/huaweicloud-sdk-agentarts
```

或直接查询：

```bash
node -p "require('@huaweicloud/huaweicloud-sdk-agentarts/package.json').version"
```

确认版本后，在安装目录中查阅目标 API 对应的请求类与字段（见下节），即可构造请求并调用。

## 查询可用方法与字段

- **方法列表**：`node_modules/@huaweicloud/huaweicloud-sdk-agentarts/v1/AgentArtsClient.d.ts`（或同目录下的`.js`）列出了全部可调用的管理面方法。
- **请求类、响应类与字段**：`node_modules/@huaweicloud/huaweicloud-sdk-agentarts/v1/model/`目录下每个类对应一个请求类或响应类，类中的属性、构造函数与`withXxx(...)`方法列出了字段名称与类型；枚举取值以同文件的枚举声明为准。
- **字段说明、是否必选、取值范围**：请参见[API参考](https://support.huaweicloud.com/api-agentarts/agentarts_07_0001.html)中对应接口页。
- **存量方法与新方法的对照**：请参见各服务使用指导：[Runtime 使用指导](runtime_user_guide.md)（智能体、智能体端点）、[Tools 使用指导](tools_user_guide.md)（代码解释器）、[Gateway 使用指导](gateway_user_guide.md)（网关、网关目标）、[Memory 使用指导](memory_user_guide.md)（记忆空间）、[模型管理使用指导](model_provider_user_guide.md)（模型提供商、模型服务、模型代理）。

## 完整示例

以下示例查询代码解释器列表，并逐个查询代码解释器的标签。其中“查询代码解释器标签”接口（`listCoreCodeInterpreterTags`）没有对应的存量高层方法，直接构造请求类即可调用：

```ts
import { ControlPlaneClient } from '@huaweicloud/agentarts-sdk';
import {
  ListCoreCodeInterpreterTagsRequest,
  ListCoreCodeInterpretersRequest,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

const cp = new ControlPlaneClient({ region: 'cn-southwest-2' });
const managementClient = cp.getClient();

// 查询代码解释器列表
const resp = await managementClient.listCoreCodeInterpreters(
  new ListCoreCodeInterpretersRequest().withLimit(10),
);
console.log((resp as any).total_count);

for (const item of resp.items ?? []) {
  if (!item.id) {
    continue;
  }
  console.log(item.id, item.name);

  // 查询该代码解释器的标签
  const tagsResp = await managementClient.listCoreCodeInterpreterTags(
    new ListCoreCodeInterpreterTagsRequest().withCodeInterpreterId(item.id),
  );
  for (const tag of tagsResp.tags ?? []) {
    console.log(tag.key, tag.value);
  }
}
```

## 相关文档

- [管理面 API 调用方式说明](management_plane_migration.md)
- [环境变量配置](environment_variables.md)