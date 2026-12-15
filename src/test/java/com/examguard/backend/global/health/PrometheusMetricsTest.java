package com.examguard.backend.global.health;

import static org.hamcrest.Matchers.containsString;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.micrometer.metrics.test.autoconfigure.AutoConfigureMetrics;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.test.web.servlet.MockMvc;

/**
 * 클러스터의 Prometheus Agent가 토큰 없이 /actuator/prometheus에서 메트릭을 가져갈 수 있는지 확인한다.
 * 테스트에서는 메트릭 내보내기가 기본으로 꺼져 있어 @AutoConfigureMetrics로 켠다.
 */
@SpringBootTest
@AutoConfigureMockMvc
@AutoConfigureMetrics
class PrometheusMetricsTest {

    @Autowired MockMvc mockMvc;

    @Test
    void prometheus_메트릭은_토큰_없이_확인된다() throws Exception {
        mockMvc.perform(get("/actuator/prometheus"))
                .andExpect(status().isOk())
                .andExpect(content().string(containsString("jvm_memory_used_bytes")))
                .andExpect(content().string(containsString("application=\"backend\"")));
    }
}
