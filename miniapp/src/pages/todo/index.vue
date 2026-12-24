<template>
  <view class="page">
    <inspection-progress />
    <view class="card">
      <text class="title">统一跟进待办</text>
      <text class="desc">
        预留页面：后续承载店长「我的待办」与督导「需我处理 / 跟进中」双端分层视图。
      </text>
    </view>
  </view>
</template>

<script setup lang="ts"></script>

<style lang="scss" scoped>
.page {
  padding: 28rpx;
}

.card {
  padding: 32rpx;
  border-radius: $sc-radius-md;
  background-color: $sc-bg-card;
  border: 1rpx solid $sc-border-color;
}

.title {
  display: block;
  margin-bottom: 12rpx;
  font-size: 32rpx;
  font-weight: 600;
}

.desc {
  display: block;
  font-size: 26rpx;
  color: $sc-text-secondary;
}
</style>
