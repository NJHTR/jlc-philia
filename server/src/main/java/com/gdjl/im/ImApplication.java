package com.gdjl.im;

import org.mybatis.spring.annotation.MapperScan;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;

@SpringBootApplication
@ConfigurationPropertiesScan
@MapperScan({
        "com.gdjl.im.auth.mapper",
        "com.gdjl.im.chat.mapper",
        "com.gdjl.im.mail.mapper",
        "com.gdjl.im.workspace.mapper"
})
public class ImApplication {

    public static void main(String[] args) {
        SpringApplication.run(ImApplication.class, args);
    }
}